/**
 * What the gesture library gets on the Mac in place of the toolkit's FlatList (metro.config.js). Its one use is to ask
 * whether something is a FlatList and then read its `_listRef`, so having one is the answer, and the list itself doesn't
 * have to come along.
 */
export default class FlatListCheck {
  static [Symbol.hasInstance](value: unknown): boolean {
    return typeof value === "object" && value !== null && "_listRef" in value;
  }
}
