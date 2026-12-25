/**
 * Tests reading which messages a conversation shows from ChatGPT's own data, against conversations of
 * the shape chatgpt.com answered in 2026-12 (`mapping`, `current_node`, thinking nodes, a note written
 * while thinking, tool calls, hidden context, replaced replies). Every id and text is synthetic.
 */
import { describe, expect, it } from 'vitest';

import { conversationIdOf, conversationMessages, inBranchOrder, readConversationMessages } from '../src/capture/chatData';
import type { ChatDataFetch } from '../src/capture/chatData';

const CHAT_ID = '6a1f0c3e-2b4d-4e8a-9c7f-1d2e3f4a5b6c';
const ORIGIN = 'https://chatgpt.com';
const TOKEN = 'test-access-token';

type MessageSpec = {
  id: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  contentType: string;
  parts: unknown[];
  recipient: string;
  channel: string | null;
  metadata: Record<string, unknown>;
};

/** A message of the data as chatgpt.com writes it. */
function message(spec: MessageSpec): Record<string, unknown> {
  return {
    id: spec.id,
    author: { role: spec.role, name: null, metadata: {} },
    content: { content_type: spec.contentType, parts: spec.parts },
    recipient: spec.recipient,
    channel: spec.channel,
    metadata: spec.metadata,
  };
}

function said(input: { id: string; role: 'user' | 'assistant'; text: string; channel: string | null }): Record<string, unknown> {
  return message({ id: input.id, role: input.role, contentType: 'text', parts: [input.text], recipient: 'all', channel: input.channel, metadata: {} });
}

/** A conversation whose current branch is `branch`, root first, with `elsewhere` hanging off `branch[at]`. */
function conversation(input: {
  branch: Record<string, unknown>[];
  elsewhere: { at: number; message: Record<string, unknown> } | null;
}): Record<string, unknown> {
  const mapping: Record<string, unknown> = {
    'root-node': { id: 'root-node', message: null, parent: null, children: [] },
  };
  let parent = 'root-node';
  const nodeIds: string[] = [];
  for (const entry of input.branch) {
    const id = String(entry.id);
    mapping[id] = { id, message: entry, parent, children: [] };
    (mapping[parent] as { children: string[] }).children.push(id);
    nodeIds.push(id);
    parent = id;
  }
  if (input.elsewhere !== null) {
    const id = String(input.elsewhere.message.id);
    const from = nodeIds[input.elsewhere.at];
    if (from === undefined) throw new Error('no node to hang the other branch off');
    mapping[id] = { id, message: input.elsewhere.message, parent: from, children: [] };
    (mapping[from] as { children: string[] }).children.push(id);
  }
  return { conversation_id: CHAT_ID, current_node: parent, mapping };
}

/** The branch on screen of a chat with a thinking reply, a note written while thinking, tools and hidden context. */
const BRANCH: Record<string, unknown>[] = [
  message({ id: 'context-1', role: 'system', contentType: 'text', parts: [''], recipient: 'all', channel: null, metadata: { is_visually_hidden_from_conversation: true } }),
  said({ id: 'user-1', role: 'user', text: 'How does the lattice proof start?', channel: null }),
  message({ id: 'thoughts-1', role: 'assistant', contentType: 'thoughts', parts: [], recipient: 'all', channel: null, metadata: {} }),
  message({ id: 'thoughts-2', role: 'assistant', contentType: 'thoughts', parts: [], recipient: 'all', channel: null, metadata: { is_visually_hidden_from_conversation: true } }),
  message({ id: 'recap-1', role: 'assistant', contentType: 'reasoning_recap', parts: [], recipient: 'all', channel: null, metadata: {} }),
  said({ id: 'reply-1', role: 'assistant', text: 'It starts from the order of the lattice.', channel: 'final' }),
  said({ id: 'user-2', role: 'user', text: 'Check it with code.', channel: null }),
  message({ id: 'note-1', role: 'assistant', contentType: 'text', parts: ['Checking it now.'], recipient: 'all', channel: 'commentary', metadata: { is_thinking_preamble_message: true } }),
  message({ id: 'call-1', role: 'assistant', contentType: 'code', parts: ['print(1)'], recipient: 'python', channel: null, metadata: {} }),
  message({ id: 'tool-1', role: 'tool', contentType: 'execution_output', parts: ['1'], recipient: 'all', channel: null, metadata: {} }),
  message({ id: 'empty-1', role: 'assistant', contentType: 'text', parts: [''], recipient: 'all', channel: 'final', metadata: {} }),
  said({ id: 'reply-2', role: 'assistant', text: 'The check holds.', channel: 'final' }),
  message({ id: 'user-3', role: 'user', contentType: 'multimodal_text', parts: [{ content_type: 'image_asset_pointer', asset_pointer: 'file-service://file-1' }], recipient: 'all', channel: null, metadata: {} }),
  said({ id: 'reply-3', role: 'assistant', text: 'That picture shows the same lattice.', channel: null }),
];

const BRANCH_IDS = BRANCH.map((entry) => String(entry.id));

describe('conversationIdOf', () => {
  it('reads the id of a chat, a GPT chat and a project chat', () => {
    expect(conversationIdOf(`/c/${CHAT_ID}`)).toBe(CHAT_ID);
    expect(conversationIdOf(`/g/g-p-0a1b2c3d4e5f-lattice-notes/c/${CHAT_ID}`)).toBe(CHAT_ID);
    expect(conversationIdOf(`/g/g-0a1b2c3d4e5f/c/${CHAT_ID}/`)).toBe(CHAT_ID);
    expect(conversationIdOf(`/c/${CHAT_ID.toUpperCase()}`)).toBe(CHAT_ID);
  });

  it('reads none on a page that shows no saved chat', () => {
    expect(conversationIdOf('/')).toBeNull();
    expect(conversationIdOf('/c/lattice-notes')).toBeNull();
    expect(conversationIdOf(`/share/${CHAT_ID}`)).toBeNull();
    expect(conversationIdOf(`/c/${CHAT_ID}extra`)).toBeNull();
  });
});

describe('conversationMessages', () => {
  it('lists the messages the page draws, in order, and every message of the branch on screen', () => {
    const messages = conversationMessages(conversation({ branch: BRANCH, elsewhere: null }));
    expect(messages.shown).toEqual(['user-1', 'reply-1', 'user-2', 'reply-2', 'user-3', 'reply-3']);
    expect(messages.branch).toEqual(BRANCH_IDS);
  });

  it('leaves out a reply ChatGPT replaced, which hangs off the branch on screen', () => {
    const replaced = said({ id: 'replaced-1', role: 'assistant', text: 'An earlier answer.', channel: 'final' });
    const messages = conversationMessages(conversation({ branch: BRANCH, elsewhere: { at: 1, message: replaced } }));
    expect(messages.shown).not.toContain('replaced-1');
    expect(messages.branch).not.toContain('replaced-1');
  });

  it('refuses data without a message tree, with a node it cannot find, or with a tree that loops', () => {
    expect(() => conversationMessages({ conversation_id: CHAT_ID })).toThrow('has no message tree');
    expect(() => conversationMessages({ current_node: 'gone', mapping: {} })).toThrow('has no node gone');
    const looping = {
      current_node: 'a',
      mapping: {
        a: { id: 'a', message: null, parent: 'b', children: [] },
        b: { id: 'b', message: null, parent: 'a', children: [] },
      },
    };
    expect(() => conversationMessages(looping)).toThrow('loops');
  });
});

describe('readConversationMessages', () => {
  /** A fake chatgpt.com: what it answers, and the requests it was sent. */
  function chatgpt(answers: Record<string, Response>): { fetch: ChatDataFetch; requests: { url: string; headers: Record<string, string> }[] } {
    const requests: { url: string; headers: Record<string, string> }[] = [];
    return {
      requests,
      fetch: (url, init) => {
        requests.push({ url, headers: init.headers });
        const answer = answers[url];
        if (answer === undefined) throw new Error(`the fake chatgpt.com has nothing at ${url}`);
        return Promise.resolve(answer);
      },
    };
  }

  const SESSION_URL = `${ORIGIN}/api/auth/session`;
  const CHAT_URL = `${ORIGIN}/backend-api/conversation/${CHAT_ID}`;

  it("asks for the session, then for the chat with the session's token, and reads its messages", async () => {
    const site = chatgpt({
      [SESSION_URL]: Response.json({ accessToken: TOKEN, user: { id: 'user-0' } }),
      [CHAT_URL]: Response.json(conversation({ branch: BRANCH, elsewhere: null })),
    });
    const messages = await readConversationMessages({ origin: ORIGIN, conversationId: CHAT_ID, fetch: site.fetch });
    expect(messages.shown).toEqual(['user-1', 'reply-1', 'user-2', 'reply-2', 'user-3', 'reply-3']);
    expect(site.requests).toEqual([
      { url: SESSION_URL, headers: {} },
      { url: CHAT_URL, headers: { Authorization: `Bearer ${TOKEN}` } },
    ]);
  });

  it('says what failed when there is no signed-in session, or ChatGPT will not answer', async () => {
    const signedOut = chatgpt({ [SESSION_URL]: Response.json({}) });
    await expect(readConversationMessages({ origin: ORIGIN, conversationId: CHAT_ID, fetch: signedOut.fetch })).rejects.toThrow(
      'ChatGPT answered no signed-in session.',
    );
    expect(signedOut.requests).toHaveLength(1);
    const refused = chatgpt({ [SESSION_URL]: new Response('', { status: 403 }) });
    await expect(readConversationMessages({ origin: ORIGIN, conversationId: CHAT_ID, fetch: refused.fetch })).rejects.toThrow(
      'ChatGPT answered HTTP 403 for the signed-in session.',
    );
    const missing = chatgpt({
      [SESSION_URL]: Response.json({ accessToken: TOKEN }),
      [CHAT_URL]: new Response('', { status: 404 }),
    });
    await expect(readConversationMessages({ origin: ORIGIN, conversationId: CHAT_ID, fetch: missing.fetch })).rejects.toThrow(
      'ChatGPT answered HTTP 404 for this chat.',
    );
  });
});

describe('inBranchOrder', () => {
  it('puts what a later walk met back between the messages around it', () => {
    const visited = ['user-1', 'reply-2', 'reply-1', 'user-2'].map((messageId) => ({ messageId, item: `read ${messageId}` }));
    expect(inBranchOrder({ visited, branch: BRANCH_IDS })).toEqual(['read user-1', 'read reply-1', 'read user-2', 'read reply-2']);
  });

  it('keeps a message the branch does not hold after the one visited before it', () => {
    const visited = ['reply-2', 'unlisted-1', 'user-1'].map((messageId) => ({ messageId, item: messageId }));
    expect(inBranchOrder({ visited, branch: BRANCH_IDS })).toEqual(['user-1', 'reply-2', 'unlisted-1']);
  });
});
