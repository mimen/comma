// The screens follow read questions through copy-start.ts. Only the server adapter names the Convex queries.
const READS = new Set(["listConversations", "listEmailThreads", "listMessages", "getConversation", "searchMessages", "messageWindow"]);
const QUERY_PATH = /^comma\/(?:queries|history):(\w+)$/;
const FILE = /(?:^|\/)client\/src\/device-copy\/from-server\.ts$/;
const TEST = /(?:^|\/)(?:__tests__|e2e)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;

const readName = (node) => node?.type === "Identifier" ? node.name
  : node?.type === "Literal" && typeof node.value === "string" ? node.value : undefined;

const noDirectConvexReads = {
  meta: {
    type: "problem",
    messages: {
      forbiddenRead: "Read `{{name}}` through lib/copy-start.ts. Only device-copy/from-server.ts may name the Convex query.",
    },
  },
  create(context) {
    const filename = String(context.filename ?? "").replaceAll("\\", "/");
    if (FILE.test(filename) || TEST.test(filename)) return {};
    const check = (node, name) => {
      if (READS.has(name)) context.report({ node, messageId: "forbiddenRead", data: { name } });
    };
    return {
      MemberExpression(node) {
        if (!node.computed || node.property.type === "Literal") check(node.property, readName(node.property));
      },
      Property(node) {
        if (node.parent.type === "ObjectPattern" && (!node.computed || node.key.type === "Literal")) check(node.key, readName(node.key));
      },
      ImportSpecifier(node) {
        if (node.importKind === "type" || node.parent.importKind === "type") return;
        const name = readName(node.imported);
        // The search client exports a screen helper with this name; it does not expose a Convex reference.
        if (name === "searchMessages" && /(?:^|\/)search-client(?:\.ts)?$/.test(node.parent.source.value)) return;
        check(node, name);
      },
      Literal(node) {
        check(node, QUERY_PATH.exec(readName(node) ?? "")?.[1]);
      },
      TemplateLiteral(node) {
        if (node.expressions.length === 0) check(node, QUERY_PATH.exec(node.quasis[0].value.cooked ?? "")?.[1]);
      },
    };
  },
};

// The copy lags a moment behind what the server has told the page. Asked directly in that moment, it brings back what is
// already gone. The runtime waits for it or asks the server.
const MAY_ASK_SUFFIXES = ["/client/src/device-copy/runtime.ts", "/client/src/device-copy/worker.ts", "/client/src/device-copy/native-link.ts"];

const noDirectCopyAsks = {
  meta: {
    type: "problem",
    messages: {
      forbiddenAsk: "Do not call `ask` on the device copy directly. Use `askSearch` or `useAnswer` from lib/copy-start.ts.",
    },
  },
  create(context) {
    const normalized = String(context.filename ?? "").replaceAll("\\", "/");
    if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(normalized) || MAY_ASK_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) return {};
    return {
      CallExpression(node) {
        const { callee } = node;
        const member = callee.type === "ChainExpression" ? callee.expression : callee;
        if (member.type !== "MemberExpression" || member.computed || member.property.name !== "ask" || member.object.type === "ThisExpression") return;
        context.report({ node: member.property, messageId: "forbiddenAsk" });
      },
    };
  },
};

export default {
  meta: { name: "device-copy-reads" },
  rules: { "no-direct-convex-reads": noDirectConvexReads, "no-direct-copy-asks": noDirectCopyAsks },
};
