/**
 * Which messages a ChatGPT conversation shows, in order, read from ChatGPT's own data rather than its
 * page — the page holds only the turns near the screen (see ./threadWalk.ts), the data the whole
 * conversation. The page stays what is read: the data says only which messages there are, so a walk
 * through the page knows when it has met every one.
 *
 * The data is what chatgpt.com itself loads (seen 2026-12): `GET /api/auth/session` answers the
 * signed-in session with an `accessToken`, and `GET /backend-api/conversation/<id>`, sent with that
 * token as a bearer token, answers the conversation as a tree of nodes, `mapping`, whose `current_node`
 * is the last message of the branch on screen; following `parent` from it to the root gives that
 * branch, without the replies it replaced. The token is used for that one request and kept nowhere.
 *
 * The branch also holds what the page never draws as a message: the model's thinking (`thoughts`,
 * `reasoning_recap`), a note it writes while thinking (`channel: "commentary"`, flagged
 * `is_thinking_preamble_message`), its calls to tools and their answers, and hidden context. Only
 * what the page is known to draw as a message is `shown`, so a walk never waits for one it cannot meet;
 * anything else the page draws is still read as the walk passes it. `branch` is every message of the
 * branch on screen, drawn or not: a message whose id is not in it is no longer in the conversation.
 */

/** A conversation's id in a page's path: `/c/<id>`, or `/g/<GPT or project>/c/<id>`. */
const CONVERSATION_PATH =
  /^\/(?:g\/[\w-]+\/)?c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i;

const SESSION_PATH = '/api/auth/session';
const CONVERSATION_DATA_PATH = '/backend-api/conversation/';

/** The channel of a reply the page draws; a note written while thinking has another. */
const FINAL_CHANNEL = 'final';
/** The recipient of a message meant for the reader rather than for a tool. */
const READER_RECIPIENT = 'all';

export type ChatDataFetch = (url: string, init: { headers: Record<string, string> }) => Promise<Response>;

/** The messages of the branch on screen, in order: those the page draws as messages, and all of them. */
export type ConversationMessages = { shown: string[]; branch: string[] };

/** The id of the conversation a page at `pathname` shows, or null for a page that shows none yet. */
export function conversationIdOf(pathname: string): string | null {
  const match = CONVERSATION_PATH.exec(pathname);
  return match === null || match[1] === undefined ? null : match[1].toLowerCase();
}

/**
 * The messages of conversation `conversationId`, asked of chatgpt.com at `origin`. Throws an Error
 * saying what failed when the session or the conversation cannot be read, or the conversation is not
 * in the shape described above.
 */
export async function readConversationMessages(input: {
  origin: string;
  conversationId: string;
  fetch: ChatDataFetch;
}): Promise<ConversationMessages> {
  const session = await readJson({ url: `${input.origin}${SESSION_PATH}`, headers: {}, fetch: input.fetch, what: 'the signed-in session' });
  if (!isRecord(session) || typeof session.accessToken !== 'string' || session.accessToken === '') {
    throw new Error('ChatGPT answered no signed-in session.');
  }
  const conversation = await readJson({
    url: `${input.origin}${CONVERSATION_DATA_PATH}${input.conversationId}`,
    headers: { Authorization: `Bearer ${session.accessToken}` },
    fetch: input.fetch,
    what: 'this chat',
  });
  return conversationMessages(conversation);
}

async function readJson(input: {
  url: string;
  headers: Record<string, string>;
  fetch: ChatDataFetch;
  what: string;
}): Promise<unknown> {
  const response = await input.fetch(input.url, { headers: input.headers });
  if (!response.ok) {
    throw new Error(`ChatGPT answered HTTP ${String(response.status)} for ${input.what}.`);
  }
  return (await response.json()) as unknown;
}

/**
 * The messages of a conversation's data: the branch from the root to `current_node`, and of it the
 * user's messages and the replies written for the reader.
 */
export function conversationMessages(conversation: unknown): ConversationMessages {
  if (!isRecord(conversation) || !isRecord(conversation.mapping) || typeof conversation.current_node !== 'string') {
    throw new Error("ChatGPT's data for this chat has no message tree.");
  }
  const mapping = conversation.mapping;
  const branch: unknown[] = [];
  const passed = new Set<string>();
  let nodeId: unknown = conversation.current_node;
  while (typeof nodeId === 'string') {
    if (passed.has(nodeId)) {
      throw new Error("ChatGPT's data for this chat has a message tree that loops.");
    }
    passed.add(nodeId);
    const node = mapping[nodeId];
    if (!isRecord(node)) {
      throw new Error(`ChatGPT's data for this chat has no node ${nodeId}.`);
    }
    branch.unshift(node.message);
    nodeId = node.parent;
  }
  const messages: ConversationMessages = { shown: [], branch: [] };
  for (const message of branch) {
    if (!isRecord(message) || typeof message.id !== 'string') continue;
    messages.branch.push(message.id);
    if (shownAsMessage(message)) {
      messages.shown.push(message.id);
    }
  }
  return messages;
}

/** Whether the page draws this message of the data as a message of its own. */
function shownAsMessage(message: Record<string, unknown>): boolean {
  if (message.recipient !== READER_RECIPIENT) return false;
  const metadata = isRecord(message.metadata) ? message.metadata : null;
  if (metadata !== null && (metadata.is_visually_hidden_from_conversation === true || metadata.is_thinking_preamble_message === true)) {
    return false;
  }
  const author = isRecord(message.author) ? message.author : null;
  const content = isRecord(message.content) ? message.content : null;
  if (author === null || content === null || !Array.isArray(content.parts)) return false;
  const parts: unknown[] = content.parts;
  const saysSomething = parts.some((part) => typeof part === 'string' && part.trim() !== '');
  if (author.role === 'user') {
    // A message of pictures alone is still drawn: its parts are not text.
    return (
      (content.content_type === 'text' || content.content_type === 'multimodal_text') &&
      (saysSomething || parts.some((part) => typeof part !== 'string'))
    );
  }
  if (author.role === 'assistant') {
    const channel = message.channel;
    return (
      content.content_type === 'text' &&
      (channel === undefined || channel === null || channel === FINAL_CHANNEL) &&
      saysSomething
    );
  }
  return false;
}

/** What a walk through the chat made of one message it visited. */
export type Visited<T> = { messageId: string; item: T };

/**
 * What walks through a chat made of the messages they visited, in the order of `branch`, the
 * conversation's: a walk that goes through the chat again visits what an earlier one missed after
 * messages below it. One whose message `branch` does not hold stays after the one visited before it.
 */
export function inBranchOrder<T>(input: { visited: readonly Visited<T>[]; branch: readonly string[] }): T[] {
  const place = new Map(input.branch.map((messageId, index) => [messageId, index]));
  let before = -1;
  const keyed = input.visited.map((entry, order) => {
    const listed = place.get(entry.messageId);
    const key = listed === undefined ? before : listed;
    before = key;
    return { key, order, item: entry.item };
  });
  keyed.sort((a, b) => a.key - b.key || a.order - b.order);
  return keyed.map((entry) => entry.item);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
