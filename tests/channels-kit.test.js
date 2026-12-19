import { describe, it, expect } from 'vitest';
import {
  waParse, waReplyBody, tgParse, tgReplyBody, slackParse, slackReplyBody,
  dcParse, dcReplyBody, msParse, msReplyBody, formatForChannel,
} from '../packages/shared/src/channels-kit.js';

describe('whatsapp', () => {
  const body = { entry: [{ changes: [{ value: { metadata: { phone_number_id: 'pn1' }, messages: [{ from: '1555123', type: 'text', text: { body: 'hello bot' } }] } }] }] };
  it('parses inbound text', () => {
    const p = waParse(body);
    expect(p).toEqual({ sender: '1555123', text: 'hello bot', phoneNumberId: 'pn1' });
  });
  it('ignores non-text', () => {
    expect(waParse({ entry: [{ changes: [{ value: { messages: [{ from: '1', type: 'image' }] } }] }] })).toBe(null);
    expect(waParse({})).toBe(null);
  });
  it('shapes the reply body', () => {
    expect(waReplyBody('1555123', 'hi')).toEqual({ messaging_product: 'whatsapp', to: '1555123', type: 'text', text: { body: 'hi' } });
  });
});

describe('telegram', () => {
  it('parses private messages', () => {
    const p = tgParse({ message: { chat: { id: 42, type: 'private' }, text: 'hi' } });
    expect(p).toEqual({ sender: '42', text: 'hi', threadId: null });
  });
  it('ignores commands and non-private chats from strangers', () => {
    expect(tgParse({ message: { chat: { id: 1, type: 'private' }, text: '/start' } })).toBe(null);
    expect(tgParse({ channel_post: { chat: { id: 1, type: 'channel' }, text: 'x' } })).toBe(null);
  });
  it('shapes replies with markdown', () => {
    const b = tgReplyBody(42, 'hello', 7);
    expect(b.chat_id).toBe(42);
    expect(b.parse_mode).toBe('Markdown');
    expect(b.message_thread_id).toBe(7);
  });
});

describe('slack', () => {
  it('parses app mentions stripping the bot tag', () => {
    const p = slackParse({ event: { type: 'app_mention', channel: 'C1', user: 'U1', text: '<@U999> what is the price' } });
    expect(p.text).toBe('what is the price');
    expect(p.sender).toBe('C1');
  });
  it('ignores bot messages and subtypes', () => {
    expect(slackParse({ event: { type: 'message', channel: 'C1', bot_id: 'B1', text: 'hi' } })).toBe(null);
    expect(slackParse({ event: { type: 'message', channel: 'C1', subtype: 'message_changed', text: 'hi' } })).toBe(null);
  });
  it('handles thread replies', () => {
    const b = slackReplyBody('C1', 'answer', '123.456');
    expect(b.thread_ts).toBe('123.456');
    expect(b.text.length).toBeLessThanOrEqual(4000);
  });
});

describe('discord', () => {
  it('detects the PING handshake', () => {
    const p = dcParse({ type: 1 });
    expect(p.ping).toBe(true);
  });
  it('parses slash-command options', () => {
    const p = dcParse({ type: 2, id: 'i1', token: 'tk', application_id: 'app1', data: { options: [{ value: 'hello there' }] }, member: { user: { id: 'u1' } } });
    expect(p.text).toBe('hello there');
    expect(p.member).toBe('u1');
    expect(p.applicationId).toBe('app1');
  });
  it('shapes the followup reply', () => {
    expect(dcReplyBody('answer')).toEqual({ type: 4, data: { content: 'answer' } });
  });
});

describe('messenger', () => {
  it('parses inbound text and skips echoes', () => {
    const p = msParse({ entry: [{ id: 'page1', messaging: [{ sender: { id: 'u9' }, message: { text: 'hi' } }] }] });
    expect(p).toEqual({ sender: 'u9', text: 'hi', pageId: 'page1' });
    expect(msParse({ entry: [{ messaging: [{ sender: { id: 'u' }, message: { is_echo: true, text: 'x' } }] }] })).toBe(null);
  });
});

describe('formatForChannel', () => {
  it('converts bold markers per platform', () => {
    const t = '**bold** and [link](https://x.y)';
    expect(formatForChannel(t, 'whatsapp')).toContain('*bold*');
    expect(formatForChannel(t, 'slack')).toContain('<https://x.y|link>');
    expect(formatForChannel(t, 'discord')).not.toContain('**');
    expect(formatForChannel(t, 'messenger')).toContain('link (https://x.y)');
  });
  it('enforces platform text limits', () => {
    expect(formatForChannel('x'.repeat(5000), 'discord').length).toBeLessThanOrEqual(2000);
    expect(formatForChannel('x'.repeat(5000), 'slack').length).toBeLessThanOrEqual(4000);
  });
});
