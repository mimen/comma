// Enforces Criterion 14 (`oneapp`): Mac-only list drawing code under
// `client/src/components/mac-lists/**` may draw already-planned rows only.
// No matching, ordering, grouping, dividers, flags, or counts belong here.

const FORBIDDEN_IMPORT_PATTERNS = [
  /^@shared\/chat-state$/,
  /(^|\/)inbox-model(\.[cm]?[jt]sx?)?$/,
  /(^|\/)today(\.[cm]?[jt]sx?)?$/,
  /(^|\/)conversation-search(\.[cm]?[jt]sx?)?$/,
  /(^|\/)message-window(\.[cm]?[jt]sx?)?$/,
  /(^|\/)mail-lens(\.[cm]?[jt]sx?)?$/,
  /(^|\/)contact-order(\.[cm]?[jt]sx?)?$/,
];

const FORBIDDEN_SYMBOLS = new Set([
  "sameDay",
  "formatDayDivider",
  "computeCounts",
  "matchesFilters",
  "planToday",
  "classifyToday",
  "deriveInboxModel",
  "filterInbox",
  "searchMatch",
  "hasEveryWord",
  "queueOrder",
  "reconcileWindow",
  "sortThread",
  "sinceYourReply",
]);

function isTestFile(filename) {
  if (!filename) return false;
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(String(filename).replaceAll("\\", "/"));
}

const noBusinessLogic = {
  meta: {
    type: "problem",
    messages: {
      forbiddenImport:
        "Mac list drawing code must not import domain logic module `{{source}}`. Keep matching, ordering, grouping, dividers, flags, and counts in shared code.",
      forbiddenSymbol:
        "Mac list drawing code must not use domain symbol `{{name}}`. Keep matching, ordering, grouping, dividers, flags, and counts in shared code.",
    },
  },
  create(context) {
    if (isTestFile(context.filename)) return {};
    return {
      ImportDeclaration(node) {
        const source = node.source?.value;
        if (typeof source === "string" && FORBIDDEN_IMPORT_PATTERNS.some((re) => re.test(source))) {
          context.report({
            node: node.source,
            messageId: "forbiddenImport",
            data: { source },
          });
          return;
        }
        for (const spec of node.specifiers ?? []) {
          const importedName =
            spec.type === "ImportSpecifier" && spec.imported?.type === "Identifier"
              ? spec.imported.name
              : spec.local?.name;
          if (importedName && FORBIDDEN_SYMBOLS.has(importedName)) {
            context.report({
              node: spec,
              messageId: "forbiddenSymbol",
              data: { name: importedName },
            });
          }
        }
      },
      CallExpression(node) {
        if (node.callee?.type === "Identifier" && FORBIDDEN_SYMBOLS.has(node.callee.name)) {
          context.report({
            node: node.callee,
            messageId: "forbiddenSymbol",
            data: { name: node.callee.name },
          });
        }
      },
    };
  },
};

export default {
  meta: { name: "mac-lists-boundary" },
  rules: { "no-business-logic": noBusinessLogic },
};
