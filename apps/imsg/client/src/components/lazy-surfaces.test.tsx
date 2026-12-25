import { expect, mock, test } from "bun:test";
import type { ComponentType, ReactNode } from "react";

// Its own process: the stand-ins below would reach every test file that ran after this one.
if (process.env.COMMA_LAZY_SURFACES_CHILD !== "1") {
  test("a pane whose code doesn't come says so and can be loaded again", async () => {
    const child = Bun.spawn([process.execPath, "test", import.meta.filename], {
      cwd: import.meta.dir, env: { ...process.env, COMMA_LAZY_SURFACES_CHILD: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ exit, output: exit ? stdout + stderr : "" }).toEqual({ exit: 0, output: "" });
  }, 30_000);
} else {
  const { JSDOM } = await import("jsdom");
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const dom = new JSDOM("<div id='root'></div>");
  let reloads = 0;
  Object.assign(globalThis, { document: dom.window.document, window: { location: { reload: () => { reloads++; } } } });
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

  const Host = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  const Button = ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) => createElement("button", { onClick: onPress }, children);
  mock.module("react-native", () => ({
    View: Host, Text: Host, Pressable: Button, ActivityIndicator: () => null, Platform: { OS: "web" },
    StyleSheet: { create: <T,>(styles: T) => styles },
  }));
  mock.module("@expo/vector-icons/Ionicons", () => ({ default: () => null }));
  mock.module("@/hooks/use-theme", () => ({ useTheme: () => ({}) }));
  mock.module("@/hooks/use-triage-theme", () => ({ useTriageTheme: () => ({}) }));
  mock.module("@/hooks/use-type", () => ({ useType: () => ({}) }));
  mock.module("@/constants/theme", () => ({ Spacing: { two: 8 } }));
  mock.module("@/lib/later", () => ({ clearPickRequest: () => undefined }));
  mock.module("@/lib/toast", () => ({ showToast: () => undefined }));
  // The conversation's code is asked for right after the first paint. No test here is about it.
  globalThis.requestAnimationFrame = () => 0;
  const { deferred } = await import("./lazy-surfaces");

  const Contacts = () => createElement("p", null, "Everyone you know");
  const OFFLINE = new Error("Failed to load chunk https://comma.test/_expo/contacts.js");
  /** The server answers a file a release took away with the start page, so it loads and the page isn't in it. */
  const TAKEN_AWAY = new Error("Requiring unknown module \"412\".");

  /** A surface whose code comes or fails as `answers` says, one answer each time it is asked for. */
  async function open(answers: (Error | ComponentType)[], ...rest: [((props: object) => React.JSX.Element)?, (() => void)?]) {
    let asked = 0;
    const Surface = deferred(async () => {
      const answer = answers[asked++];
      if (!answer || answer instanceof Error) throw answer ?? new Error("asked too often");
      return answer;
    }, ...rest);
    const place = document.createElement("div");
    const mount = async () => {
      const root = createRoot(place);
      await act(async () => { root.render(createElement(Surface)); });
      return () => act(async () => { root.unmount(); });
    };
    const close = await mount();
    return {
      says: () => place.textContent ?? "", asked: () => asked, close, reopen: mount,
      press: async (label: string) => {
        const button = [...place.querySelectorAll("button")].find((each) => each.textContent === label);
        if (!button) throw new Error(`no ${label} button in "${place.textContent}"`);
        await act(async () => { button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
      },
    };
  }

  test("code that comes shows, with nothing said", async () => {
    const page = await open([Contacts]);
    expect(page.says()).toBe("Everyone you know");
  });

  test("with the connection gone it says so, and Try again loads it once the connection is back", async () => {
    const page = await open([OFFLINE, OFFLINE, Contacts]);
    expect(page.says()).toContain("Couldn't load this page");
    await page.press("Try again");
    expect(page.says()).toContain("Couldn't load this page");
    await page.press("Try again");
    expect(page.says()).toBe("Everyone you know");
    expect({ asked: page.asked(), reloads }).toEqual({ asked: 3, reloads: 0 });
  });

  test("code a release took away can't be asked for again, so the button reloads Comma", async () => {
    const page = await open([TAKEN_AWAY]);
    expect(page.says()).toContain("Couldn't load this page");
    await page.press("Reload");
    expect({ asked: page.asked(), reloads }).toEqual({ asked: 1, reloads: 1 });
  });

  test("opening it again asks again by itself", async () => {
    const page = await open([OFFLINE, Contacts]);
    await page.close();
    await page.reopen();
    expect(page.says()).toBe("Everyone you know");
  });

  test("a row, picker or overlay keeps its own fallback and its own answer to a failure", async () => {
    let told = 0;
    const page = await open([OFFLINE], () => createElement("p", null, "a still row"), () => { told++; });
    expect({ says: page.says(), told }).toEqual({ says: "a still row", told: 1 });
  });
}
