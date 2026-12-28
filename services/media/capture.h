#ifndef RB_CAPTURE_H
#define RB_CAPTURE_H

#include <stdint.h>

typedef struct capture Capture;
Capture *rb_open(int pid, int left, int top, int width, int height,
                 int window_width, int window_height,
                 int out_width, int out_height, int fps, int bitrate);
void rb_close(Capture *c);
int rb_frame(Capture *c, int force, int refresh, uint64_t pts, int bitrate,
             unsigned char **bytes, int64_t *capture_us);
void rb_free(unsigned char *bytes);

#endif
