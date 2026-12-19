// P1 voice text (docs/p1/P1-design.md §9 D1, §11). The client (Siri Shortcut, later Even AI)
// has already transcribed speech; the relay only accepts a bounded, single-line sentence,
// neutralises Discord markup, and posts it under a header that marks it as a relayed,
// conversation-only request (posted silently: the phone/G2 is alerted only by Chris's reply,
// whose first line is the answer and last line the request ID). The owner's policy decision D1: anything that needs real
// action is confirmed in Discord first — stated in the post, enforced by Chris's own policy. Exception (2026-11-22): a
// responder with voice_actions "allowed" (an assistant's own channel) may change its own records under the guard rules below.

/** Siri and other free-text clients. */
export const MAX_VOICE_CHARS = 500;
/** Paired G2 glasses, every target (owner decision 2, 2026-12-19): fits under both kinds of fixed text below. */
export const MAX_G2_CHARS = 1100;
/** Discord's limit for one message. Compared with UTF-16 length, the larger way to count. */
export const DISCORD_MAX_CHARS = 2000;
const UUID_ANY = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
// C0/C1 controls, zero-width and bidi override characters.
const INVISIBLE_RANGES: [number, number][] = [[0x00, 0x1f], [0x7f, 0x9f], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x2064], [0x2066, 0x2069], [0xfeff, 0xfeff]];
const cp = (n: number) => '\\u' + n.toString(16).padStart(4, '0');
const INVISIBLE = new RegExp('[' + INVISIBLE_RANGES.map(([a, b]) => `${cp(a)}-${cp(b)}`).join('') + ']', 'g');

export type TextCheck = { ok: true; text: string } | { ok: false; code: 'text_required' | 'text_empty' | 'text_too_long' | 'text_not_allowed' };

/** Length as counted against MAX_VOICE_CHARS / MAX_G2_CHARS: characters of the sentence as it would be posted. */
export const voiceLength = (raw: string) => [...oneLine(raw)].length;

// One line only: a multi-line input could imitate the relay header ("요청 ID: …").
const oneLine = (raw: string) => raw.normalize('NFC').replace(INVISIBLE, ' ').replace(/\s+/g, ' ').trim();

export function normalizeVoiceText(raw: unknown, maxChars = MAX_VOICE_CHARS): TextCheck {
  if (typeof raw !== 'string') return { ok: false, code: 'text_required' };
  let t = oneLine(raw);
  if (!t) return { ok: false, code: 'text_empty' };
  if ([...t].length > maxChars) return { ok: false, code: 'text_too_long' };
  // A UUID in the sentence could be echoed by Chris and confuse request-ID correlation.
  if (UUID_ANY.test(t)) return { ok: false, code: 'text_not_allowed' };
  // No user/role/channel mentions, @everyone/@here or other <…> markup can survive.
  // (allowed_mentions already blocks pings; this also keeps the raw text inert for other bots.)
  t = t.replace(/</g, '‹').replace(/>/g, '›').replace(/@/g, '＠');
  return { ok: true, text: t };
}

export interface VoiceRequestOptions {
  requestId: string;
  principalId: string;
  /** The bot mentioned on the question line: the target's responder (Chris unless the registry says otherwise). */
  responderBotId: string;
  text: string;
  ownerTitle?: string;
  /** 'confirm' (default, Chris): real actions are confirmed in Discord. 'allowed': the responder may change its own records. */
  voiceActions?: 'confirm' | 'allowed';
}

const LENGTH_RULE =
  '답은 한 메시지로, 마크다운 없이 한국어 문장으로 시작해 주세요. 내용의 양과 복잡도에 따라 본문 분량을 약 300·600·900·1200·1500자 중 필요한 최소 단계로 선택해 처음부터 충분히 요약하되, 본문은 최대 1500자 이내로 해 주세요. 길이를 억지로 채우거나 300자씩 여러 메시지로 나누지 말고, 추가 요청을 기다리며 필요한 정보를 생략하지 마세요. 위 요청 ID는 본문 분량과 별도로 답변 맨 마지막 줄에 그대로 적어 주세요.';

export function renderVoiceRequest(o: VoiceRequestOptions): string {
  const owner = o.ownerTitle ?? '사용자';
  if (o.voiceActions !== 'allowed') {
    return [
      '[G2 음성 중계 · 인증된 사용자 요청 · 대화 전용]',
      `요청 ID: ${o.requestId}`,
      `인증 주체: ${o.principalId} (작성자는 중계 봇 · 음성 인식 문장이라 오인식이 있을 수 있음)`,
      `<@${o.responderBotId}> ${o.text}`,
      `${LENGTH_RULE} 실행·발송·설정 변경이 필요한 일이면 실행하지 말고, Discord에서 ${owner} 확인을 받겠다고만 답해 주세요.`,
    ].join('\n');
  }
  // An assistant's own channel where the owner approved voice changes (docs/responders.md). The glasses show text
  // only and the sentence may be misheard, so: plain text with item numbers, one clearly named item at a time,
  // ranges/bulk only after a spoken confirmation, nothing sent outside.
  return [
    '[G2 음성 중계 · 인증된 사용자 요청 · 처리 허용]',
    `요청 ID: ${o.requestId}`,
    `인증 주체: ${o.principalId} (작성자는 중계 봇 · 음성 인식 문장이라 오인식이 있을 수 있음)`,
    `<@${o.responderBotId}> ${o.text}`,
    [
      LENGTH_RULE,
      '안경에서는 버튼을 누를 수 없으니 버튼·카드·첨부 없이 일반 글 한 메시지로 답하고, 항목 번호는 글 안에 그대로 적어 주세요.',
      `이 요청은 조회뿐 아니라 담당 기록의 상태 변경(완료·진행·보류·대기·취소·등록·질문 답변 등)도 처리해도 됩니다. 음성 인식 문장이라 오인식이 있을 수 있으니, 대상 항목이 하나로 분명할 때만 실행하고, 바꾼 항목의 번호·제목·바뀐 상태와 되돌리는 말(예: "방금 거 취소")을 답에 적어 주세요.`,
      `대상이 분명하지 않거나, "전부"·"다"처럼 범위로 여러 항목을 바꾸는 일이면 실행하지 말고 후보와 바꿀 내용을 보여 준 뒤, 다음 음성 요청의 확인("진행해")을 받고 실행해 주세요.`,
      `메일·메시지를 밖으로 보내는 일과 설정 변경은 하지 말고, Discord에서 ${owner} 확인을 받겠다고 답해 주세요.`,
    ].join(' '),
  ].join('\n');
}

/** The spoken question inside a posted voice request (the mention line), or null (other format or text purged). */
export function voiceQuestion(rendered: string | null): string | null {
  const m = /^<@!?\d+> (.+)$/m.exec(rendered ?? '');
  return m ? m[1]!.trim() : null;
}

/** Display text for glasses/Siri: drop the echoed request ID line and markdown decoration. */
export function cleanReply(text: string, requestId: string): string {
  const id = requestId.replace(/[^0-9a-f-]/gi, '');
  const idRe = new RegExp(id, 'ig');
  const lines: string[] = [];
  for (const raw of text.split('\n')) {
    let line = raw;
    if (line.toLowerCase().includes(id.toLowerCase())) {
      line = line.replace(idRe, '').replace(/요청\s*ID\s*[:：]?/gi, '');
      // Nothing left but punctuation/markup → it was only the ID line.
      if (!/[\p{L}\p{N}]/u.test(line)) continue;
    }
    lines.push(
      line
        .replace(/^\s{0,3}#{1,6}\s+/, '')
        .replace(/^\s*>\s?/, '')
        .replace(/\*\*|__|`/g, '')
        .trim(),
    );
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Korean status line for clients that just show/speak `reply` (Siri Shortcut). `name`: who was asked. */
export function statusMessage(status: string, errorCode: string | null, name = 'Chris'): string {
  switch (status) {
    case 'accepted':
    case 'sending':
    case 'awaiting_reply':
      return `아직 ${name} 답을 기다리는 중입니다. 잠시 후 다시 확인해 주세요.`;
    case 'delivery_unknown':
      return '전송됐는지 확인하지 못했습니다. Discord에서 확인해 주세요.';
    case 'timed_out':
      return `${name === 'Chris' ? 'Chris가' : `${name} 비서가`} 제한 시간 안에 답하지 않았습니다. 나중에 다시 확인해 주세요.`;
    case 'ambiguous_response':
      return '답을 이 질문과 확실히 연결하지 못했습니다. Discord에서 확인해 주세요.';
    case 'failed':
      if (errorCode?.startsWith('target_')) return `${targetReason(errorCode.slice(7))} 보내지 않았습니다.`;
      return `전송에 실패했습니다 (${errorCode ?? 'unknown'}).`;
    default:
      return '';
  }
}

/** Why a target cannot be used, as a short Korean phrase (TargetCheck.reason / 'removed'). */
export function targetReason(reason: string): string {
  const m: Record<string, string> = {
    thread_archived: 'TF 스레드가 보관되어',
    thread_locked: 'TF 스레드가 잠겨 있어',
    not_thread_member: '중계 봇이 TF 스레드 멤버가 아니어서',
    no_access: '중계 봇이 이 대상에 접근할 수 없어',
    not_found: '대상을 찾을 수 없어',
    removed: '등록에서 빠진 대상이라',
  };
  return m[reason] ?? `이 대상을 지금 쓸 수 없어 (${reason})`;
}

export function errorMessage(code: string, maxChars = MAX_VOICE_CHARS): string {
  const m: Record<string, string> = {
    unauthenticated: '인증에 실패했습니다. 단축어의 토큰을 확인해 주세요.',
    principal_disabled: '이 기기의 접근이 꺼져 있습니다.',
    scope_not_allowed: '이 토큰으로는 이 기능을 쓸 수 없습니다.',
    tailnet_identity_required: 'Tailscale 연결을 확인해 주세요.',
    rate_limited: '요청이 너무 잦습니다. 잠시 후 다시 시도해 주세요.',
    channel_busy: '이전 질문의 답을 기다리는 중입니다. 잠시 후 다시 시도해 주세요.',
    relay_not_ready: '중계 서비스가 Discord에 연결되어 있지 않습니다.',
    text_required: '보낼 문장이 없습니다.',
    text_empty: '말씀을 인식하지 못했습니다.',
    text_too_long: `문장이 너무 깁니다 (${maxChars}자 이내).`,
    post_too_long: '안내문까지 합치면 Discord 한 메시지를 넘어 보내지 않았습니다. 나눠서 다시 말해 주세요.',
    text_not_allowed: '보낼 수 없는 문장입니다.',
    not_found: '요청을 찾을 수 없습니다.',
    device_revoked: '이 기기의 등록이 취소되었습니다. 다시 등록해 주세요.',
    transcript_not_found: '인식된 문장을 찾을 수 없습니다. 다시 말해 주세요.',
    transcript_expired: '인식한 지 오래되었습니다. 다시 말해 주세요.',
    text_not_allowed_for_device: '이 기기는 음성 인식 문장만 보낼 수 있습니다.',
    target_mismatch: '대화 대상이 바뀌었습니다. 대상을 확인하고 다시 말해 주세요.',
    target_unavailable: '이 대화 대상은 지금 쓸 수 없어 보내지 않았습니다.',
    target_not_found: '등록되지 않은 대화 대상입니다.',
    switch_blocked_pending: '답을 기다리는 중이라 대상을 바꿀 수 없습니다.',
  };
  return m[code] ?? `요청을 처리하지 못했습니다 (${code}).`;
}
