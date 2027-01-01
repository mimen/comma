import { isAutomatedAddress } from "./platform-profile";
import type { ChatSummary } from "./types";

/**
 * Whether a conversation gets a quiet "Settle?" on its row. Nobody should be told to settle a message that wants an
 * answer, so anything unsure gets no hint, and no hints at all is normal.
 */

export type SettleHint = "automated" | "closing";

export const HINT_AGE_MS = 24 * 60 * 60_000;

const CLOSING_EMOJI = /^(?:(?:👍|👌|✅|✔|☑|🙏|🫡|🤝|💯)[\u{1F3FB}-\u{1F3FF}]?\uFE0F?\s*)+$/u;
const CLOSING_PHRASE = new RegExp(
  "^(?:ok|okay|kk|got it|sounds good|will do|perfect|no worries|no problem|thanks|thank you|thx|done|noted|all good)"
  + "(?:,? (?:bro|man|dude|bud|buddy|mate|boss|fam|team|so much))?$",
);
const AFFECTION = /\b(?:lov(?:e|ed|es|ing|ely)|miss(?:ed|es|ing)?|hug(?:s|ged|ging)?|xo(?:xo)?|merry|happy|congrat\w*|proud|sorry|birthday|holidays?|feel(?:ing)? better)\b|[❤♥♡❣💌💋🥰😍😘😗😙😚🤗🫶🥹🥳🎄🎅]|[\u{1F493}-\u{1F49F}]|[\u{1F90D}-\u{1F90E}\u{1F9E1}]|[\u{1FA75}-\u{1FA77}]|<3/iu;
const LINK = /\bhttps?:\/\/|\bwww\.|\b[a-z0-9-]+\.(?:com|net|org|co|io|me|app|link|ly|gg|us|info|biz)\b/i;
/** "Reply STOP to opt out" and its variants. The bare verb form needs the capitals, so "text stop by later" is a person. */
const OPT_OUT = /\bstop\b["'”’]?\s*(?:to|2|=)\s*(?:opt[- ]?out|end|quit|cancel|unsubscribe|stop)\b/i;
const OPT_OUT_VERB = /\b(?:[Rr]eply|REPLY|[Tt]e?xt|TE?XT|[Ss]end|SEND)\s+["'“‘]?STOP\b/;
/** Signs that an automated text still wants something done. */
const ACTION = /\b(?:verif\w*|confirm\w*|fraud\w*|suspicious|unusual|unauthorized|security|declined|failed|(?:past |over)?due|pay(?:ments?|ing)?|paid|bill(?:s|ing)?|invoice|balance|appointments?|appt|reservations?|deliver\w*|pick(?:ed|ing)?[- ]?up|expir\w*|action (?:is )?(?:required|needed)|respond|response|call (?:us|me|now|back)|urgent\w*|alert|reminder)\b|\$\s?\d|\b\d[\d,.]*\s?(?:dollars|usd)\b|\b(?:reply|text) ["'“‘]?(?:y|yes|n|no|c|\d)\b/i;

const isAutomatedText = (text: string, address: string | undefined): boolean =>
  (address !== undefined && isAutomatedAddress(address)) || OPT_OUT.test(text) || OPT_OUT_VERB.test(text);

/** A message's text alone, read the same way for a row's hint and for what a late reply teaches. */
export function hintOfText(text: string, address: string | undefined): SettleHint | null {
  if (text.trim() === "" || text.includes("?") || AFFECTION.test(text)) return null;
  if (isAutomatedText(text, address)) return ACTION.test(text) ? null : "automated";
  if (LINK.test(text)) return null;
  // One full stop or any exclamation marks still close. An ellipsis may not.
  const said = text.trim().toLowerCase().replace(/(?:!+|(?<!\.)\.)$/, "").replace(/\s+/g, " ");
  return CLOSING_EMOJI.test(text.trim()) || CLOSING_PHRASE.test(said) ? "closing" : null;
}

export function settleHint(chat: ChatSummary, now: number): SettleHint | null {
  const last = chat.lastMessage;
  if (!last || last.isFromMe || last.hasAttachments || now - last.dateCreated < HINT_AGE_MS) return null;
  if (chat.kind !== "dm" || !chat.flags.unresponded || chat.flags.pinned || chat.draft || chat.agent || chat.talk) return null;
  if (chat.later?.followUp?.due || chat.later?.returned) return null;
  const hint = hintOfText(last.text, chat.participants[0]?.address);
  return hint === "closing" && chat.settleHintsOff ? null : hint;
}
