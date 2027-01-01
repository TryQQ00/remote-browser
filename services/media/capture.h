#ifndef RB_CAPTURE_H
#define RB_CAPTURE_H

#include <stdint.h>

typedef struct capture Capture;
typedef struct {
    int64_t damage_us, read_us, convert_us, scale_us, x264_us, pull_us;
    int xshm;
} FrameTimes;
Capture *rb_open(int pid, int left, int top, int width, int height,
                 int window_width, int window_height,
                 int out_width, int out_height, int fps, int bitrate,
                 unsigned long *source);
void rb_close(Capture *c);
int rb_wait(Capture *c, int timeout_ms);
void rb_wake(Capture *c, int cancel);
int rb_frame(Capture *c, int force, int refresh, uint64_t pts, int bitrate,
             unsigned char **bytes, FrameTimes *times);
void rb_free(unsigned char *bytes);

#endif
