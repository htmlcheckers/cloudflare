// Small helpers shared by the online modules.

export const clock = {
  now: () => Date.now(),
  after(ms, fn) {
    const id = setTimeout(fn, ms);
    return () => clearTimeout(id);
  }
};

export const opposite = (color) => (color === "white" ? "black" : "white");
