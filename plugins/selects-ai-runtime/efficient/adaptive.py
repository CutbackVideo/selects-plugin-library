"""Content-driven sampling on the 12 Hz grid for one tracking pass."""

from frames import FrameView


class AdaptiveFrames(FrameView):
    def __init__(self, reader, image_size, positions, ticks, fps, rect):
        super().__init__(reader, image_size, tuple(positions[i] for i in ticks))
        self.ticks = ticks
        self.fps = fps
        left, top, right, bottom = rect
        self.seed_width = right - left
        self.seed_area = self.seed_width * (bottom - top)
        self.cursor = 0
        self.frame = 0
        self.previous_frame = 0
        self.previous_box = None
        self.gap = 0
        self.stride = 1
        self.protected = False

    def next_sample(self, index):
        # Called when the current tensor is consumed. The next decode overlaps
        # inference, so its stride can only depend on already completed masks.
        self.frame = self.ticks[self.cursor]
        if self.cursor == len(self.ticks) - 1:
            return None
        self.cursor = min(self.cursor + self.stride, len(self.ticks) - 1)
        return self.cursor

    def observe(self, index, box):
        previous = self.previous_box
        seconds = (self.frame - self.previous_frame) / self.fps
        self.previous_frame = self.frame
        self.previous_box = box
        self.gap = self.gap + 1 if box is None else 0
        # A mask that immediately expands around the seed may include
        # neighboring objects. Keep dense evidence throughout that pass.
        if index <= 2 and box is not None:
            area = (box[2] - box[0]) * (box[3] - box[1])
            if area > self.seed_area * 1.30:
                self.protected = True
        self.stride = 1
        if self.protected or self.fps < 12 or index == 0:
            return
        if box is None:
            if self.gap > 2:
                self.stride = 3 if self.seed_width < 0.10 else 4
            return
        if previous is None:
            return

        width = max(previous[2] - previous[0], 0.02)
        height = max(previous[3] - previous[1], 0.02)
        dl, dt, dr, db = (a - b for a, b in zip(box, previous))
        movement = max(abs(dl + dr) / (2 * width), abs(dt + db) / (2 * height))
        scale = max(abs(dl - dr) / width, abs(dt - db) / height)
        change = max(movement, 0.75 * scale) / seconds
        if self.seed_width < 0.10:
            self.stride = 1 if change > 2.4 else 2 if change > 1.15 else 3
        elif change > 4:
            self.stride = 1
        elif change > 1.9:
            self.stride = 2
        elif change > 0.85:
            self.stride = 3
        elif change <= 0.7 and self.seed_area >= 0.025:
            self.stride = 5
        else:
            self.stride = 4
