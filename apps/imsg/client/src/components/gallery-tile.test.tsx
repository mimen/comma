import { afterAll, expect, mock, test } from "bun:test";

if (process.env.COMMA_GALLERY_TILE_CHILD !== "1") {
  test("a shared photo says it is unavailable only when it is", async () => {
    const child = Bun.spawn([process.execPath, "test", import.meta.filename], {
      cwd: import.meta.dir, env: { ...process.env, COMMA_GALLERY_TILE_CHILD: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect({ exit, output: exit ? stdout + stderr : "" }).toEqual({ exit: 0, output: "" });
  });
} else {
  const { JSDOM } = await import("jsdom");
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const dom = new JSDOM("<div id='root'></div>");
  Object.assign(globalThis, { window: dom.window, document: dom.window.document });
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  afterAll(() => dom.window.close());
  const box = ({ children }: { children?: React.ReactNode }) => createElement("div", null, children);
  mock.module("react-native", () => ({ View: box, Pressable: box, StyleSheet: { create: <T,>(styles: T) => styles } }));
  mock.module("expo-image", () => ({ Image: ({ source }: { source: { uri: string } }) => createElement("img", { src: source.uri }) }));
  mock.module("@expo/vector-icons/Ionicons", () => ({ default: () => null }));
  mock.module("./media-unavailable", () => ({ MediaUnavailable: () => createElement("p", null, "unavailable") }));
  let kept: string | null = null;
  mock.module("@/hooks/use-cached-thumbnail", () => ({ useCachedThumbnail: () => kept }));
  const { GalleryTile } = await import("./gallery-tile");

  const show = async (photo: { thumbUrl: string | null; originalUrl: string | null }) => {
    const container = dom.window.document.getElementById("root")!;
    const root = createRoot(container);
    await act(async () => { root.render(createElement(GalleryTile, { item: { guid: "p", dateCreated: 1, isVideo: false, ...photo }, index: 0, tile: 80, onPress: () => {} } as never)); });
    const seen = { text: container.textContent, image: container.querySelector("img")?.getAttribute("src") ?? null };
    await act(async () => root.unmount());
    return seen;
  };
  const stored = { thumbUrl: "https://photos.test/p", originalUrl: null };

  test("while the device is searched for it, the tile stays empty", async () => {
    kept = null;
    expect(await show(stored)).toEqual({ text: "", image: null });
  });
  test("a kept photo shows", async () => {
    kept = "blob:kept";
    expect(await show(stored)).toEqual({ text: "", image: "blob:kept" });
  });
  test("one that was never stored says so", async () => {
    kept = null;
    expect(await show({ thumbUrl: null, originalUrl: null })).toEqual({ text: "unavailable", image: null });
  });
}
