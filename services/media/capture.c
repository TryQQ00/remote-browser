// Adapted from webrtc-poc/pion/x11window_linux.go. Only read an isolated
// Chrome pixmap. In particular, XGetImage(window) is unsafe for occluded
// regions on X11, and XGetImage(root) would expose other apps and dialogs.
#include "capture.h"
#include <X11/Xatom.h>
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <X11/extensions/XShm.h>
#include <X11/extensions/Xcomposite.h>
#include <X11/extensions/Xdamage.h>
#include <gst/app/gstappsrc.h>
#include <gst/app/gstappsink.h>
#include <gst/video/video-event.h>
#include <errno.h>
#include <poll.h>
#include <stdatomic.h>
#include <string.h>
#include <sys/eventfd.h>
#include <sys/shm.h>
#include <unistd.h>

// One private mapping per capture. The owner and each outstanding GstMemory
// hold references; the owner may only write while it is the sole holder.
typedef struct {
    XShmSegmentInfo info;
    XImage *image;
    atomic_int refs;
    int attached, marked;
} SharedImage;

struct capture {
    Display *d;
    Window window;
    Pixmap pixmap;
    SharedImage *shared;
    Damage damage;
    int wake_fd, dirty, pid, ww, wh;
    atomic_int cancelled;
    Atom active, clients, stacking, window_type, window_pid;
    int damage_event, left, top, width, height, bitrate;
    GstElement *pipeline, *src, *sink, *encoder;
    gint64 convert_start, convert_end, scale_start, scale_end, x264_start, x264_end;
};

// Single input AU in flight. Probes run before appsink publishes its sample,
// so the capture owner can read these timestamps after pulling that sample.
static GstPadProbeReturn stamp(GstPad *pad, GstPadProbeInfo *info, gpointer data) {
    (void)pad;
    (void)info;
    *(gint64 *)data = g_get_monotonic_time();
    return GST_PAD_PROBE_OK;
}

static void measure(GstElement *pipeline, const char *name, gint64 *start, gint64 *end) {
    GstElement *element = gst_bin_get_by_name(GST_BIN(pipeline), name);
    if (!element) return;
    GstPad *sink = gst_element_get_static_pad(element, "sink");
    GstPad *src = gst_element_get_static_pad(element, "src");
    gst_pad_add_probe(sink, GST_PAD_PROBE_TYPE_BUFFER, stamp, start, NULL);
    gst_pad_add_probe(src, GST_PAD_PROBE_TYPE_BUFFER, stamp, end, NULL);
    gst_object_unref(sink);
    gst_object_unref(src);
    gst_object_unref(element);
}

// Xlib is used by one capture loop. Errors (e.g. a vanished window) must
// terminate that capture instead of falling back to another source.
static int x_error;
static unsigned long error_serial;
static int on_error(Display *d, XErrorEvent *ev) {
    (void)d;
    // Never swallow an unrelated X error when an optional SHM request fails.
    error_serial = x_error ? 0 : ev->serial;
    x_error = ev->error_code;
    return 0;
}

static unsigned long *props(Display *d, Window w, const char *name,
                            Atom type, unsigned long *count) {
    Atom actual;
    int format;
    unsigned long after;
    unsigned char *data = NULL;
    *count = 0;
    int rc = XGetWindowProperty(d, w, XInternAtom(d, name, False),
                                0, 512, False, type,
                                &actual, &format, count, &after, &data);
    if (rc != Success || type != actual || format != 32 || !*count) {
        if (data) XFree(data);
        *count = 0;
        return NULL;
    }
    return (unsigned long *)data;
}

static unsigned long prop(Display *d, Window w, const char *name, Atom type) {
    unsigned long count;
    unsigned long *v = props(d, w, name, type, &count);
    if (!v) return 0;
    unsigned long result = *v;
    XFree(v);
    return result;
}

// Never match a title or a renderer-controlled string. Fluxbox lists managed
// client windows from bottom to top. Ignore override-redirect menus and
// require a unique match or the active window when several have this size.
static Window find_window(Capture *c, int pid, int ww, int wh) {
    Display *d = c->d;
    Window root = DefaultRootWindow(d);
    Atom normal = XInternAtom(d, "_NET_WM_WINDOW_TYPE_NORMAL", False);
    Window active = prop(d, root, "_NET_ACTIVE_WINDOW", XA_WINDOW);
    unsigned long count;
    Window *list = props(d, root, "_NET_CLIENT_LIST_STACKING", XA_WINDOW, &count);
    if (!list) list = props(d, root, "_NET_CLIENT_LIST", XA_WINDOW, &count);
    Window result = None;
    int matches = 0;
    for (unsigned long i = 0; i < count; ++i) {
        Window w = list[i];
        XWindowAttributes a;
        if (w == root || !XGetWindowAttributes(d, w, &a) || a.override_redirect ||
            a.map_state != IsViewable || a.depth != 24 || a.border_width != 0 ||
            a.width < c->left + c->width || a.height < c->top + c->height ||
            (ww && a.width != ww) || (wh && a.height != wh)) continue;
        if (prop(d, w, "_NET_WM_PID", XA_CARDINAL) != (unsigned long)pid) continue;
        Atom type = prop(d, w, "_NET_WM_WINDOW_TYPE", XA_ATOM);
        if (type && type != normal) continue;
        XClassHint hint = {0};
        if (!XGetClassHint(d, w, &hint)) continue;
        int is_chrome = hint.res_class && !strcasecmp(hint.res_class, "Google-chrome");
        if (hint.res_class) XFree(hint.res_class);
        if (hint.res_name) XFree(hint.res_name);
        if (!is_chrome) continue;
        result = w;
        if (w == active) { matches = 1; break; }
        ++matches;
    }
    if (list) XFree(list);
    return matches == 1 ? result : None;
}

static int image_format(Capture *c, XImage *img) {
    return img && img->width == c->width && img->height == c->height &&
        img->format == ZPixmap && img->depth == 24 && img->bits_per_pixel == 32 &&
        img->byte_order == LSBFirst && img->bytes_per_line == c->width * 4;
}

// May run on a GStreamer thread, including after XCloseDisplay. Never call
// Xlib here. The wrapped memory only needs its local mapping to stay alive.
static void release_shared(gpointer data) {
    SharedImage *s = data;
    if (atomic_fetch_sub(&s->refs, 1) != 1) return;
    if (s->info.shmaddr != (char *)-1) shmdt(s->info.shmaddr);
    g_free(s);
}

static void detach_shared(Capture *c) {
    SharedImage *s = c->shared;
    if (!s) return;
    c->shared = NULL;
    if (s->attached) {
        XShmDetach(c->d, &s->info);
        XSync(c->d, False);
    }
    if (s->image) {
        s->image->data = NULL;
        XDestroyImage(s->image);
    }
    if (!s->marked && s->info.shmid >= 0) shmctl(s->info.shmid, IPC_RMID, NULL);
    release_shared(s);
}

// MIT-SHM is optional even if the extension is advertised (e.g. distinct
// IPC namespaces). Confirm the server's attach before marking for deletion.
static void try_shared(Capture *c) {
    if (g_strcmp0(g_getenv("WEBRTC_XSHM"), "true") || !XShmQueryExtension(c->d)) return;
    XWindowAttributes a;
    if (!XGetWindowAttributes(c->d, c->window, &a) || x_error || a.depth != 24) return;
    SharedImage *s = g_try_new0(SharedImage, 1);
    if (!s) return;
    c->shared = s;
    atomic_init(&s->refs, 1);
    s->info.shmid = -1;
    s->info.shmaddr = (char *)-1;
    s->image = XShmCreateImage(c->d, a.visual, a.depth, ZPixmap, NULL, &s->info,
                               c->width, c->height);
    if (!image_format(c, s->image) || s->image->red_mask != 0xff0000 ||
        s->image->green_mask != 0xff00 || s->image->blue_mask != 0xff) goto fail;
    size_t size = (size_t)s->image->bytes_per_line * s->image->height;
    s->info.shmid = shmget(IPC_PRIVATE, size, IPC_CREAT | 0600);
    if (s->info.shmid < 0) goto fail;
    s->info.shmaddr = shmat(s->info.shmid, NULL, 0);
    if (s->info.shmaddr == (char *)-1) goto fail;
    s->image->data = s->info.shmaddr;
    s->info.readOnly = False;
    unsigned long serial = NextRequest(c->d);
    s->attached = XShmAttach(c->d, &s->info);
    XSync(c->d, False);
    if (x_error && serial && error_serial == serial) {
        x_error = 0;
        s->attached = 0;
    }
    if (!s->attached || x_error || shmctl(s->info.shmid, IPC_RMID, NULL) < 0) goto fail;
    s->marked = 1;
    return;
fail:
    detach_shared(c);
}

void rb_close(Capture *c) {
    if (!c) return;
    if (c->pipeline) gst_element_set_state(c->pipeline, GST_STATE_NULL);
    if (c->src) gst_object_unref(c->src);
    if (c->sink) gst_object_unref(c->sink);
    if (c->encoder) gst_object_unref(c->encoder);
    if (c->pipeline) gst_object_unref(c->pipeline);
    detach_shared(c);
    if (c->d) XCloseDisplay(c->d); // also releases pixmap, damage and redirect
    if (c->wake_fd >= 0) close(c->wake_fd);
    g_free(c);
}

Capture *rb_open(int pid, int left, int top, int width, int height,
                 int ww, int wh, int out_width, int out_height,
                 int fps, int bitrate, unsigned long *source) {
    gst_init(NULL, NULL);
    XSetErrorHandler(on_error);
    x_error = 0;
    Capture *c = g_new0(Capture, 1);
    c->wake_fd = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
    atomic_init(&c->cancelled, 0);
    c->pid = pid;
    c->ww = ww;
    c->wh = wh;
    c->d = XOpenDisplay(NULL);
    c->left = left;
    c->top = top;
    c->width = width;
    c->height = height;
    c->bitrate = bitrate;
    Display *d = c->d;
    int event, error;
    if (c->wake_fd < 0 || !d || !XCompositeQueryExtension(d, &event, &error) ||
        !XDamageQueryExtension(d, &c->damage_event, &error)) goto fail;
    c->active = XInternAtom(d, "_NET_ACTIVE_WINDOW", False);
    c->clients = XInternAtom(d, "_NET_CLIENT_LIST", False);
    c->stacking = XInternAtom(d, "_NET_CLIENT_LIST_STACKING", False);
    c->window_type = XInternAtom(d, "_NET_WM_WINDOW_TYPE", False);
    c->window_pid = XInternAtom(d, "_NET_WM_PID", False);
    XSelectInput(d, DefaultRootWindow(d), PropertyChangeMask);
    c->window = find_window(c, pid, ww, wh);
    if (!c->window || (*source && *source != c->window)) goto fail;
    XSelectInput(d, c->window, StructureNotifyMask | PropertyChangeMask);
    XCompositeRedirectWindow(d, c->window, CompositeRedirectAutomatic);
    c->pixmap = XCompositeNameWindowPixmap(d, c->window);
    c->damage = XDamageCreate(d, c->window, XDamageReportNonEmpty);
    XSync(d, False);
    if (!c->pixmap || !c->damage || find_window(c, pid, ww, wh) != c->window || x_error)
        goto fail;
    try_shared(c);
    if (x_error) goto fail;

    // Exactly one raw frame in flight, no queue after the encoder. Output AU
    // alignment and Annex B let Pion packetize SPS/PPS and IDR together.
    GError *parse_error = NULL;
    gchar *spec = g_strdup_printf(
        "appsrc name=src is-live=true format=time max-buffers=1 "
        "caps=video/x-raw,format=BGRx,width=%d,height=%d,framerate=%d/1,pixel-aspect-ratio=1/1 "
        "! videoconvert name=convert ! video/x-raw,format=I420 "
        "! videoscale name=scale add-borders=false ! video/x-raw,width=%d,height=%d,pixel-aspect-ratio=1/1 "
        "! x264enc name=enc tune=zerolatency speed-preset=ultrafast "
        "threads=2 sliced-threads=true rc-lookahead=0 sync-lookahead=0 bframes=0 "
        "bitrate=%d key-int-max=%d vbv-buf-capacity=250 byte-stream=true "
        "! video/x-h264,profile=constrained-baseline,stream-format=byte-stream,alignment=au "
        "! appsink name=sink sync=false async=false max-buffers=1 enable-last-sample=false",
        width, height, fps, out_width, out_height, bitrate, fps*2);
    c->pipeline = gst_parse_launch(spec, &parse_error);
    g_free(spec);
    if (parse_error) { g_error_free(parse_error); goto fail; }
    if (!c->pipeline) goto fail;
    measure(c->pipeline, "convert", &c->convert_start, &c->convert_end);
    measure(c->pipeline, "scale", &c->scale_start, &c->scale_end);
    measure(c->pipeline, "enc", &c->x264_start, &c->x264_end);
    c->src = gst_bin_get_by_name(GST_BIN(c->pipeline), "src");
    c->sink = gst_bin_get_by_name(GST_BIN(c->pipeline), "sink");
    c->encoder = gst_bin_get_by_name(GST_BIN(c->pipeline), "enc");
    if (!c->src || !c->sink || !c->encoder ||
        gst_element_set_state(c->pipeline, GST_STATE_PLAYING) == GST_STATE_CHANGE_FAILURE)
        goto fail;
    *source = c->window;
    return c;
fail:
    rb_close(c);
    return NULL;
}

static void destroy_image(gpointer p) {
    XDestroyImage((XImage *)p);
}

// This is the only call allowed concurrently with the capture owner. An
// ordinary wake never cancels an encoded reference frame. A cancellation
// retires the entire pipeline and can never be cleared on this capture.
void rb_wake(Capture *c, int cancel) {
    if (cancel) atomic_store(&c->cancelled, 1);
    while (eventfd_write(c->wake_fd, 1) < 0 && errno == EINTR) {}
}

// Like Selkies' wait_for_frame, leave changes coalesced until the next
// permitted capture. Only poll the selected window's connection for events.
int rb_wait(Capture *c, int timeout_ms) {
    if (timeout_ms <= 0 || c->dirty || XPending(c->d)) return 1;
    struct pollfd fds[] = {
        { ConnectionNumber(c->d), POLLIN, 0 },
        { c->wake_fd, POLLIN, 0 }
    };
    int n = poll(fds, 2, timeout_ms);
    if (n < 0) return errno == EINTR ? 0 : -1;
    if (fds[1].revents) {
        eventfd_t count;
        while (eventfd_read(c->wake_fd, &count) < 0 && errno == EINTR) {}
        return 0;
    }
    if (fds[0].revents & (POLLERR | POLLHUP | POLLNVAL)) return -1;
    return 1;
}

static int source_valid(Capture *c) {
    int recheck = 0;
    while (XPending(c->d)) {
        XEvent ev;
        XNextEvent(c->d, &ev);
        if (ev.type == c->damage_event + XDamageNotify) c->dirty = 1;
        if (ev.type == DestroyNotify || ev.type == UnmapNotify ||
            ev.type == ConfigureNotify || ev.type == ReparentNotify) return 0;
        if (ev.type == PropertyNotify) {
            Atom a = ev.xproperty.atom;
            if (a == c->active || a == c->clients || a == c->stacking ||
                a == c->window_pid || a == XA_WM_CLASS || a == c->window_type)
                recheck = 1;
        }
    }
    if (recheck && find_window(c, c->pid, c->ww, c->wh) != c->window) return 0;
    return !x_error && !atomic_load(&c->cancelled);
}

static XImage *read_pixels(Capture *c, FrameTimes *times) {
    SharedImage *s = c->shared;
    times->xshm = 0;
    if (s && atomic_load(&s->refs) == 1) {
        unsigned long serial = NextRequest(c->d);
        if (XShmGetImage(c->d, c->pixmap, s->image, c->left, c->top, AllPlanes) &&
            !x_error && image_format(c, s->image)) {
            times->xshm = 1;
            return s->image;
        }
        // A bad drawable or changed geometry is a lost source, not a hint
        // to try another one. Only recover from an isolated SHM failure.
        if (x_error && (!serial || error_serial != serial || x_error == BadDrawable ||
                        x_error == BadMatch || x_error == BadWindow)) return NULL;
        if (x_error) {
            int opcode, event, first_error, failure = x_error;
            x_error = 0;
            // The server can already have discarded this attachment.
            // Detaching it twice would turn the fallback into an X error.
            if (XQueryExtension(c->d, SHMNAME, &opcode, &event, &first_error) &&
                failure == first_error + BadShmSeg) s->attached = 0;
        }
        detach_shared(c);
        if (!source_valid(c) || find_window(c, c->pid, c->ww, c->wh) != c->window ||
            x_error) return NULL;
    }
    // Also used if a downstream element still retains the previous frame.
    return XGetImage(c->d, c->pixmap, c->left, c->top, c->width, c->height, AllPlanes, ZPixmap);
}

int rb_frame(Capture *c, int force, int refresh, uint64_t pts, int bitrate,
             unsigned char **bytes, FrameTimes *times) {
    gint64 start = g_get_monotonic_time();
    if (!source_valid(c)) return -1;
    if (!c->dirty && !refresh && !force) return 0;
    if (c->dirty) XDamageSubtract(c->d, c->damage, None, None);
    c->dirty = 0;
    gint64 read_start = g_get_monotonic_time();
    times->damage_us = read_start - start;
    XImage *img = read_pixels(c, times);
    if (!image_format(c, img) || x_error) {
        if (img && !times->xshm) XDestroyImage(img);
        return -1;
    }
    times->read_us = g_get_monotonic_time() - read_start;
    if (bitrate != c->bitrate) {
        g_object_set(c->encoder, "bitrate", (guint)bitrate, NULL);
        c->bitrate = bitrate;
    }
    if (force) {
        gst_element_send_event(c->encoder,
            gst_video_event_new_downstream_force_key_unit(
                GST_CLOCK_TIME_NONE, GST_CLOCK_TIME_NONE, GST_CLOCK_TIME_NONE, TRUE, 0));
    }
    gsize size = img->bytes_per_line * img->height;
    gpointer owner = img;
    GDestroyNotify release = destroy_image;
    if (times->xshm) {
        atomic_fetch_add(&c->shared->refs, 1);
        owner = c->shared;
        release = release_shared;
    }
    GstBuffer *raw = gst_buffer_new_wrapped_full(
        GST_MEMORY_FLAG_READONLY, img->data, size, 0, size, owner, release);
    if (!raw) { release(owner); return -2; }
    GST_BUFFER_PTS(raw) = pts;
    if (gst_app_src_push_buffer(GST_APP_SRC(c->src), raw) != GST_FLOW_OK) return -2;
    gint64 pull_start = g_get_monotonic_time();
    GstSample *sample;
    do {
        if (atomic_load(&c->cancelled)) return -1;
        sample = gst_app_sink_try_pull_sample(GST_APP_SINK(c->sink), 25 * GST_MSECOND);
    } while (!sample && !gst_app_sink_is_eos(GST_APP_SINK(c->sink)) &&
             g_get_monotonic_time() - pull_start < G_TIME_SPAN_SECOND);
    if (!sample) return -2;
    // Inclusive wall time waiting for the pipeline, not an additional stage.
    times->pull_us = g_get_monotonic_time() - pull_start;
    times->convert_us = c->convert_end - c->convert_start;
    times->scale_us = c->scale_end - c->scale_start;
    times->x264_us = c->x264_end - c->x264_start;
    // The XGetImage reply and encoding may have raced a geometry or PID
    // change. Preserve new damage for the next frame, reject stale output.
    if (!source_valid(c)) { gst_sample_unref(sample); return -1; }
    GstBuffer *buf = gst_sample_get_buffer(sample);
    gsize n = 0;
    gst_buffer_extract_dup(buf, 0, gst_buffer_get_size(buf), (gpointer *)bytes, &n);
    gst_sample_unref(sample);
    return n ? (int)n : -2;
}

void rb_free(unsigned char *bytes) { g_free(bytes); }
