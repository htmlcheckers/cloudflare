import test from "node:test";
import assert from "node:assert/strict";
import { SoundService } from "../public/assets/js/services/sound.js";
import { createStorage } from "../public/assets/js/services/storage.js";
import { memoryBackend } from "./helpers.js";

function makeSound() {
  const storage = createStorage(() => memoryBackend());
  storage.set("soundEnabled", "true");
  const clips = [];
  const sound = new SoundService({
    storage,
    createAudio: () => {
      const clip = { currentTime: 0, plays: 0, play() { this.plays++; this.startedAt = this.currentTime; return Promise.resolve(); } };
      clips.push(clip);
      return clip;
    }
  });
  return { sound, clips };
}

test("replaying a clip that is still playing restarts it from the beginning (REVIEW §8)", () => {
  const { sound, clips } = makeSound();
  sound.play("move");
  assert.equal(clips.length, 1);
  clips[0].currentTime = 0.8; // part-way through the clip
  sound.play("move");
  assert.equal(clips.length, 1, "the same clip is reused");
  assert.equal(clips[0].plays, 2);
  assert.equal(clips[0].startedAt, 0, "the second play starts at 0");
});

test("nothing plays while sound is off", () => {
  const { sound, clips } = makeSound();
  sound.enabled = false;
  sound.play("move");
  assert.equal(clips.length, 0);
});
