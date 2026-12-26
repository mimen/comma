/** On the iPhone nothing calls this: the Mac lists are for the web. Without a browser's own moment to draw in, it just runs `change`. */
export const drawNow = (change: () => void): void => change();
