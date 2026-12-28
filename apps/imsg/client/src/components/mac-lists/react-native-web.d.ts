/** The two parts of react-native-web that view-and-text.web.tsx uses. The package ships no types. */
declare module "react-native-web" {
  import type { ReactElement } from "react";

  export const StyleSheet: { create<T extends Record<string, object>>(styles: T): T };
  export function unstable_createElement(type: string, props: { style?: unknown }): ReactElement<Record<string, unknown>, string>;
}
