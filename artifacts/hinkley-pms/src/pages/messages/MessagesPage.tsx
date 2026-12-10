import { useState, type ReactNode } from "react";
import { Link } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { Clock, ExternalLink, MessageCircle, MessageSquare, PlugZap, Send } from "lucide-react";
import {
  getGetMessagesQueryKey, getGetSmoobuConversationQueryKey, useGetMessages, useGetSmoobuConversation, useSendSmoobuReply, useSendWhatsappReply,
  type GuestThread, type Messages, type SmoobuReplyResult, type SmoobuReplyService, type WhatsappConversation, type WhatsappMessagePreview, type WhatsappReplyResult, type WhatsappReplyService,
} from "@workspace/api-client-react";
import { errorText } from "@/components/action-modals";
import { WHATSAPP_LINE_LABELS } from "@/lib/whatsapp-lines";
import "./messages.css";

// Messages: WhatsApp conversations on the main number and Ed's number, kept
// apart by number (forwarded by Ed's server to our Supabase receiver) and the
// newest Smoobu guest threads, in one place. WhatsApp chats on the main number
// can be answered here within 24 hours of the guest's last message: the API
// asks Hinkley's ops server to send (the browser never holds a key or chooses
// the numbers). Smoobu replies are sent in Smoobu.

const WHATSAPP_URL = "https://web.whatsapp.com";
const SMOOBU_URL = "https://login.smoobu.com";
const messagesQueryOptions = { query: { queryKey: getGetMessagesQueryKey(), refetchInterval: 60_000, retry: false } };
const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;

const TYPE_LABELS: Record<string, string> = { image: "Photo", video: "Video", audio: "Voice note", voice: "Voice note", document: "File", sticker: "Sticker", location: "Location", reaction: "Reaction", contacts: "Contact card" };

function waitedFor(since: string): string {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(since)) / 60_000));
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h`;
  return `${Math.round(minutes / 1440)} days`;
}

export default function MessagesPage() {
  const query = useGetMessages(messagesQueryOptions);
  const data = query.data;
  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">WhatsApp · Smoobu</div>
          <h1 className="page-title">Messages</h1>
          <p className="page-sub">Guest and tenant messages in one place. {(data?.whatsapp.replyService.mode !== "off" && data?.whatsapp.replyService.canSend) || data?.smoobuReplies.enabled ? "Click Reply on a conversation to answer it here." : "Replies are sent in WhatsApp and Smoobu."}</p>
        </div>
      </div>

      {query.isLoading && <section className="panel hh-msg-note">Loading messages…</section>}
      {query.isError && <section className="panel"><div className="empty-state"><PlugZap size={21} /><h3>Messages could not be loaded</h3><p>{errorText(query.error)}</p></div></section>}

      {data && (
        <>
          <div className="hh-msg-sum">
            {data.whatsapp.repliesTracked && tile(<Clock size={17} />, data.whatsapp.waiting, "waiting for a reply on WhatsApp", data.whatsapp.waiting ? "warn" : "good")}
            {tile(<MessageCircle size={17} />, data.whatsapp.today, `WhatsApp ${data.whatsapp.today === 1 ? "conversation" : "conversations"} today`)}
            {!data.smoobu.error && tile(<MessageSquare size={17} />, data.smoobu.unreadMessages, "unread in Smoobu", data.smoobu.unreadMessages ? "warn" : "")}
          </div>
          <div className="hh-msg-grid">
            <WhatsappPanel inbox={data.whatsapp} />
            <SmoobuPanel smoobu={data.smoobu} replies={data.smoobuReplies} />
          </div>
        </>
      )}
    </>
  );
}

function tile(icon: ReactNode, value: number, label: string, tone = "") {
  return <div className={tone}>{icon}<strong>{value.toLocaleString("en-GB")}</strong> {label}</div>;
}

type Show = "all" | "waiting" | "main" | "ed";
const SHOW: Record<Show, { label: string; test: (conversation: WhatsappConversation) => boolean }> = {
  all: { label: "All", test: () => true },
  waiting: { label: "Waiting", test: (conversation) => conversation.replyState === "waiting" },
  main: { label: "Main number", test: (conversation) => conversation.line !== "ed" },
  ed: { label: "Ed's number", test: (conversation) => conversation.line === "ed" },
};

function WhatsappPanel({ inbox }: { inbox: Messages["whatsapp"] }) {
  const [show, setShow] = useState<Show>("all");
  // Chats waiting for an answer first, longest wait at the top; the rest newest first.
  const waitedAt = (conversation: WhatsappConversation) => Date.parse(conversation.waitingSince ?? conversation.lastMessageAt);
  const sorted = [...inbox.conversations].sort((a, b) => {
    const aw = inbox.repliesTracked && a.replyState === "waiting", bw = inbox.repliesTracked && b.replyState === "waiting";
    return aw !== bw ? (aw ? -1 : 1) : aw ? waitedAt(a) - waitedAt(b) : 0;
  });
  const listed = sorted.filter(SHOW[show].test);
  const options = (Object.keys(SHOW) as Show[]).filter((key) => key !== "waiting" || inbox.repliesTracked).filter((key) => key !== "ed" || inbox.conversations.some(SHOW.ed.test));
  const shown = inbox.conversationCount > inbox.conversations.length ? `the newest ${inbox.conversations.length} of ${inbox.conversationCount} chats` : `${plural(inbox.conversationCount, "chat")}`;
  return (
    <section className="panel hh-msg-panel">
      <div className="panel-head">
        <div>
          <div className="panel-title">WhatsApp</div>
          <div className="panel-caption">Main number and Ed's number. Showing {shown} from the last 30 days{inbox.repliesTracked ? ", waiting chats first" : ""}.{inbox.receiving && !inbox.repliesTracked ? " Replies sent from the phone aren't forwarded yet, so answered conversations aren't marked." : ""}</div>
        </div>
        <a className="button" href={WHATSAPP_URL} target="_blank" rel="noreferrer">Reply in WhatsApp <ExternalLink size={13} /></a>
      </div>
      {inbox.replyService.mode === "test" && <div className="hh-msg-testmode" role="status"><strong>TEST MODE</strong> Replies are checked but not sent: guests receive nothing.</div>}
      {inbox.conversations.length > 0 && (
        <div className="hh-msg-filters" role="group" aria-label="Show">
          {options.map((key) => (
            <button key={key} type="button" className={show === key ? "active" : ""} aria-pressed={show === key} onClick={() => setShow(key)}>
              {SHOW[key].label} <span>{inbox.conversations.filter(SHOW[key].test).length}</span>
            </button>
          ))}
        </div>
      )}
      {!inbox.receiving ? <div className="empty-state"><MessageCircle size={21} /><h3>WhatsApp isn't forwarding yet</h3><p>Messages to the main WhatsApp number will appear here once forwarding is switched on.</p></div>
        : !inbox.conversations.length ? <div className="empty-state"><MessageCircle size={21} /><h3>No WhatsApp messages in the last 30 days</h3></div>
          : !listed.length ? <div className="empty-state"><MessageCircle size={21} /><h3>{show === "waiting" ? "Nothing waiting for a reply" : "No chats here"}</h3></div>
            : <ul className="hh-msg-list">{listed.map((conversation) => <WhatsappRow key={conversation.id} conversation={conversation} repliesTracked={inbox.repliesTracked} service={inbox.replyService} />)}</ul>}
    </section>
  );
}

const textOf = (message: { preview: string | null; messageType: string }) =>
  message.messageType === "unsupported" ? "A message WhatsApp can't show here (open WhatsApp to see it)"
    : message.messageType === "edit" ? `Edited: ${message.preview ?? "(new text not sent)"}`
      : message.messageType === "reaction" ? `Reacted ${message.preview ?? ""}`.trim()
        : message.preview ?? TYPE_LABELS[message.messageType] ?? "Message";

// Short labels for a stored reply that wasn't sent (the full message is shown when it happens).
const REASON_LABELS: Record<string, string> = {
  outside_window: "over 24 hours, reply on the phone", number_not_enabled: "replies not enabled for this number", staff_not_allowed: "not allowed to send",
  undeliverable: "number not on WhatsApp", too_many: "too many replies, try again shortly", provider_error: "WhatsApp refused it",
  switched_off: "replies switched off", not_configured: "replies not set up", bad_key: "service problem", bad_request: "couldn't be sent",
};

// How a reply sent from this page went, with WhatsApp's delivery ticks once sent.
function ReplyTag({ message }: { message: WhatsappMessagePreview }) {
  if (message.delivery === "failed") return <span className="hh-msg-tag bad">Failed{message.deliveryError ? `: ${message.deliveryError}` : ""}</span>;
  if (message.replyStatus === "pending") return <span className="hh-msg-tag">Sending…</span>;
  if (message.replyStatus === "test") return <span className="hh-msg-tag test">Test – not sent</span>;
  if (message.replyStatus === "unknown") return <span className="hh-msg-tag warn">Check WhatsApp on the phone</span>;
  if (message.replyStatus === "failed") return <span className="hh-msg-tag bad">Not sent{message.replyReason && REASON_LABELS[message.replyReason] ? `: ${REASON_LABELS[message.replyReason]}` : ""}</span>;
  if (message.delivery === "read") return <span className="hh-msg-tag read" title="Read">✓✓ Read</span>;
  if (message.delivery === "delivered") return <span className="hh-msg-tag" title="Delivered">✓✓ Delivered</span>;
  if (message.delivery === "sent" || message.replyStatus === "sent") return <span className="hh-msg-tag" title="Sent">✓ Sent</span>;
  return null;
}

const windowLeft = (closesAt: string) => {
  const minutes = Math.max(1, Math.floor((Date.parse(closesAt) - Date.now()) / 60_000));
  return minutes < 60 ? `Window closes in ${minutes} min` : `Window closes in ${Math.floor(minutes / 60)} h`;
};
const MAX_REPLY = 4096;

// Reply box: plain text up to 4,096 characters. Our API fills in the numbers and
// the sender; Send is disabled while a reply is on its way.
function ReplyBox({ conversation, onDone }: { conversation: WhatsappConversation; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [text, setText] = useState("");
  const [result, setResult] = useState<WhatsappReplyResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState<string | null>(null);
  const mutation = useSendWhatsappReply({
    mutation: {
      onSuccess: (answer) => { setResult(answer); setError(null); if (answer.ok) setText(""); },
      onError: (failure) => { setError(errorText(failure)); setResult(null); },
      onSettled: () => { setSending(null); void queryClient.invalidateQueries({ queryKey: getGetMessagesQueryKey() }); },
    },
  });
  const reply = conversation.reply;
  if (!reply.enabled) return <div className="hh-msg-replybox"><p className="hh-msg-replynote">{reply.reason ?? "Replies aren't available for this chat."}</p></div>;
  const trimmed = text.trim();
  const send = () => {
    if (!trimmed || trimmed.length > MAX_REPLY || mutation.isPending) return;
    setResult(null); setError(null); setSending(trimmed);
    mutation.mutate({ data: { conversationId: conversation.id, text: trimmed } });
  };
  return (
    <div className="hh-msg-replybox">
      {sending && <div className="hh-msg-pending"><small>Sending…</small><span>{sending}</span></div>}
      <label className="sr-only" htmlFor={`reply-${conversation.id}`}>Reply to {conversation.name ?? "this contact"}</label>
      <textarea id={`reply-${conversation.id}`} value={text} maxLength={MAX_REPLY} rows={3} placeholder="Write a reply…" disabled={mutation.isPending}
        onChange={(event) => setText(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) send(); }} />
      <div className="hh-msg-replyfoot">
        <small>{reply.windowClosesAt ? windowLeft(reply.windowClosesAt) : ""}{reply.windowClosesAt ? " · " : ""}{text.length.toLocaleString("en-GB")} / {MAX_REPLY.toLocaleString("en-GB")}</small>
        <span>
          <button type="button" className="button" onClick={onDone} disabled={mutation.isPending}>Close</button>
          <button type="button" className="button primary" onClick={send} disabled={!trimmed || trimmed.length > MAX_REPLY || mutation.isPending}><Send size={13} /> {mutation.isPending ? "Sending…" : "Send"}</button>
        </span>
      </div>
      {result && <p className={`hh-msg-replynote ${result.status === "sent" ? "good" : result.status === "test" ? "" : "bad"}`} role="status">{result.status === "test" ? "Test – not sent. " : ""}{result.status === "test" ? "The guest received nothing." : result.message}</p>}
      {error && <p className="hh-msg-replynote bad" role="alert">{error}</p>}
    </div>
  );
}

// Their latest message first, then our reply if it came after, so a reply is
// always read with what it answered. "Show conversation" opens the last few messages.
function WhatsappRow({ conversation, repliesTracked, service }: { conversation: WhatsappConversation; repliesTracked: boolean; service: WhatsappReplyService }) {
  const [open, setOpen] = useState(false);
  const [replying, setReplying] = useState(false);
  // The box is hidden while the service is off, and on Ed's number (he answers it himself).
  const canShowReply = service.mode !== "off" && conversation.line !== "ed";
  const waiting = repliesTracked && conversation.replyState === "waiting" && conversation.waitingSince;
  const lastIn = [...conversation.recent].reverse().find((message) => message.direction === "in");
  const lastOut = conversation.lastDirection === "out" ? conversation.recent[conversation.recent.length - 1] : undefined;
  const fallback = { preview: conversation.preview, messageType: conversation.messageType };
  return (
    <li>
      <div>
        <div className="hh-msg-who"><strong>{conversation.name ?? "WhatsApp contact"}</strong><span className={`hh-msg-line ${conversation.line}`} title="The Hinkley Homes number this chat is on">{WHATSAPP_LINE_LABELS[conversation.line]}</span></div>
        <small>Their number ends {conversation.numberEnding} · {when(conversation.lastMessageAt)}</small>
        {lastIn && <p><span className="hh-msg-them">They wrote{lastOut ? ` (${when(lastIn.at)})` : ""}: </span>{textOf(lastIn)}</p>}
        {lastOut ? <p className="hh-msg-reply"><span className="hh-msg-you">{lastIn ? "We replied" : "We wrote"}: </span>{textOf(lastOut)}</p>
          : !lastIn && <p>{conversation.lastDirection === "out" && <span className="hh-msg-you">We wrote: </span>}{textOf(fallback)}</p>}
        <div className="hh-msg-actions">
          {conversation.recent.length > 2 && (
            <button type="button" className="hh-msg-more" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Hide conversation" : `Show conversation (last ${conversation.recent.length})`}</button>
          )}
          {canShowReply && !replying && (
            <button type="button" className="hh-msg-more" onClick={() => { setReplying(true); setOpen(true); }} title={conversation.reply.enabled ? undefined : conversation.reply.reason ?? undefined}>
              Reply{conversation.reply.enabled && conversation.reply.windowClosesAt ? ` · ${windowLeft(conversation.reply.windowClosesAt).replace("Window closes", "closes")}` : ""}
            </button>
          )}
        </div>
        {(open || replying) && (
          <ol className="hh-msg-thread">
            {conversation.recent.map((message, index) => (
              <li key={`${message.at}-${index}`} className={`${message.direction}${message.replyStatus === "failed" || message.delivery === "failed" ? " failed" : ""}`}>
                <small>{message.direction === "in" ? "They wrote" : message.staffName ? `${message.staffName} replied` : "We replied"} · {when(message.at)}</small>
                <span>{textOf(message)}</span>
                {message.direction === "out" && <ReplyTag message={message} />}
              </li>
            ))}
          </ol>
        )}
        {replying && <ReplyBox conversation={conversation} onDone={() => setReplying(false)} />}
      </div>
      <div className="hh-msg-end">
        {waiting ? <span className="status pending" title={`Waiting since ${when(conversation.waitingSince!)}`}>Waiting {waitedFor(conversation.waitingSince!)}</span>
          : !repliesTracked ? null
            : conversation.replyState === "replied" ? <span className="hh-msg-done">Replied</span>
              : conversation.replyState === "no_reply_needed" ? <span className="hh-msg-done" title="They ended with a reaction, an emoji or a thanks">No reply needed</span>
                : conversation.replyState === "eds_number" ? <span className="hh-msg-done" title="Ed answers chats on his own number">Ed answers</span> : null}
        {waiting && conversation.unanswered > 1 && <small>{plural(conversation.unanswered, "message")}</small>}
      </div>
    </li>
  );
}

function SmoobuPanel({ smoobu, replies }: { smoobu: Messages["smoobu"]; replies: SmoobuReplyService }) {
  return (
    <section className="panel hh-msg-panel">
      <div className="panel-head">
        <div><div className="panel-title">Smoobu guests</div><div className="panel-caption">The newest {smoobu.threads.length || ""} Airbnb, Booking.com and direct conversations{smoobu.unreadMessages ? ` · ${smoobu.unreadMessages.toLocaleString("en-GB")} unread` : ""}</div></div>
        <a className="button" href={SMOOBU_URL} target="_blank" rel="noreferrer">Open Smoobu <ExternalLink size={13} /></a>
      </div>
      {replies.mode === "test" && <div className="hh-msg-testmode" role="status"><strong>TEST MODE</strong> Replies are checked but not sent: guests receive nothing.</div>}
      {smoobu.error ? <div className="empty-state"><MessageSquare size={21} /><h3>Smoobu messages could not be loaded</h3><p>{smoobu.error}</p></div>
        : !smoobu.threads.length ? <div className="empty-state"><MessageSquare size={21} /><h3>No guest messages yet</h3></div>
          : <ul className="hh-msg-list">{smoobu.threads.map((thread, index) => <SmoobuRow key={thread.bookingId ?? index} thread={thread} replies={replies} />)}</ul>}
    </section>
  );
}

const SMOOBU_STATUS: Record<string, string> = { pending: "Sending…", test: "Test – not sent", failed: "Not sent", unknown: "Check Smoobu: it may have gone" };

function SmoobuRow({ thread, replies }: { thread: GuestThread; replies: SmoobuReplyService }) {
  const [replying, setReplying] = useState(false);
  const [full, setFull] = useState(false);
  // The preview is cut to 160 characters; the whole latest message is in `text`.
  const longer = Boolean(thread.text && thread.preview && thread.text.replace(/\s+/g, " ").trim().length > thread.preview.length);
  return (
    <li>
      <div>
        <strong>{thread.guestName ?? "Guest"}</strong>
        <small>{[thread.apartmentName, thread.lastMessageAt ? new Date(thread.lastMessageAt).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : null].filter(Boolean).join(" · ")}</small>
        {full && thread.text ? <p className="hh-msg-full">{thread.text}</p> : thread.preview && <p>{thread.preview}{longer ? "…" : ""}</p>}
        <div className="hh-msg-actions">
          {longer && <button type="button" className="hh-msg-more" aria-expanded={full} onClick={() => setFull(!full)}>{full ? "Show less" : "Show full message"}</button>}
          {replies.mode !== "off" && thread.bookingId && !replying && (
            <button type="button" className="hh-msg-more" onClick={() => setReplying(true)} title={replies.reason ?? undefined}>Reply</button>
          )}
        </div>
        {replying && thread.bookingId && <SmoobuReplyBox bookingId={thread.bookingId} guestName={thread.guestName} onDone={() => setReplying(false)} />}
      </div>
    </li>
  );
}

// Loads the conversation live from Smoobu when opened. A reply is sent with the
// newest message id we showed, so it's held back if anything new arrived.
function SmoobuReplyBox({ bookingId, guestName, onDone }: { bookingId: string; guestName: string | null; onDone: () => void }) {
  const queryClient = useQueryClient();
  const conversation = useGetSmoobuConversation(bookingId, { query: { queryKey: getGetSmoobuConversationQueryKey(bookingId), retry: false, staleTime: 0 } });
  const [text, setText] = useState("");
  const [result, setResult] = useState<SmoobuReplyResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mutation = useSendSmoobuReply({
    mutation: {
      onSuccess: (answer) => { setResult(answer); setError(null); if (answer.ok) setText(""); },
      onError: (failure) => { setError(errorText(failure)); setResult(null); },
      onSettled: () => {
        void queryClient.invalidateQueries({ queryKey: getGetSmoobuConversationQueryKey(bookingId) });
        void queryClient.invalidateQueries({ queryKey: getGetMessagesQueryKey() });
      },
    },
  });
  const data = conversation.data;
  const trimmed = text.trim();
  const send = () => {
    if (!data || !trimmed || trimmed.length > MAX_SMOOBU || mutation.isPending) return;
    setResult(null); setError(null);
    mutation.mutate({ bookingId, data: { text: trimmed, lastSeenMessageId: data.lastSeenMessageId } });
  };
  // Replies from here that aren't in Smoobu's conversation (test, failed, unknown, still sending).
  const notInSmoobu = (data?.replies ?? []).filter((reply) => reply.status !== "sent").slice(-3);
  return (
    <div className="hh-msg-replybox">
      {conversation.isLoading && <p className="hh-msg-replynote">Loading the conversation from Smoobu…</p>}
      {conversation.isError && <p className="hh-msg-replynote bad">{errorText(conversation.error)}</p>}
      {data && (
        <>
          <ol className="hh-msg-thread">
            {data.messages.map((message) => (
              <li key={message.id} className={message.direction}>
                <small>{message.direction === "in" ? "Guest wrote" : "We replied"}{message.at ? ` · ${ukWallTime(message.at)}` : ""}</small>
                <span>{message.text ?? "Message"}</span>
              </li>
            ))}
            {notInSmoobu.map((reply) => (
              <li key={reply.id} className={`out${reply.status === "failed" ? " failed" : ""}`}>
                <small>{reply.staffName} from the PMS · {when(reply.at)}</small>
                <span>{reply.text}</span>
                <span className={`hh-msg-tag ${reply.status === "failed" ? "bad" : reply.status === "pending" ? "" : "warn"}`}>{SMOOBU_STATUS[reply.status]}</span>
              </li>
            ))}
          </ol>
          {!data.messages.length && !notInSmoobu.length && <p className="hh-msg-replynote">Smoobu has no guest chat for this booking yet. The latest item is usually a booking notification (see Show full message above), so check in Smoobu how this guest is contacted before replying.</p>}
          {!data.reply.enabled ? <p className="hh-msg-replynote">{data.reply.reason}</p> : (
            <>
              <label className="sr-only" htmlFor={`smoobu-reply-${bookingId}`}>Reply to {guestName ?? "this guest"}</label>
              <textarea id={`smoobu-reply-${bookingId}`} value={text} maxLength={MAX_SMOOBU} rows={3} placeholder="Write a reply…" disabled={mutation.isPending}
                onChange={(event) => setText(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) send(); }} />
            </>
          )}
        </>
      )}
      <div className="hh-msg-replyfoot">
        <small>{data?.reply.enabled ? `Sent by Smoobu to the guest's booking channel · ${text.length.toLocaleString("en-GB")} / ${MAX_SMOOBU.toLocaleString("en-GB")}` : ""}</small>
        <span>
          <button type="button" className="button" onClick={onDone} disabled={mutation.isPending}>Close</button>
          {data?.reply.enabled && <button type="button" className="button primary" onClick={send} disabled={!trimmed || trimmed.length > MAX_SMOOBU || mutation.isPending}><Send size={13} /> {mutation.isPending ? "Sending…" : "Send"}</button>}
        </span>
      </div>
      {result && <p className={`hh-msg-replynote ${result.status === "sent" ? "good" : result.status === "test" ? "" : "bad"}`} role="status">{result.message}</p>}
      {error && <p className="hh-msg-replynote bad" role="alert">{error}</p>}
    </div>
  );
}
const MAX_SMOOBU = 4000;
// Smoobu gives UK local times with no zone ("2026-12-10T09:30:00"): show them as given, whatever the browser's zone.
const ukWallTime = (at: string) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(at) ? new Date(`${at.slice(0, 19)}Z`).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }) : at;

// Overview strip: WhatsApp and Smoobu at a glance, with a link that always works.
export function MessagesStrip() {
  const query = useGetMessages(messagesQueryOptions);
  const data = query.data;
  return (
    <section className="panel hh-perf-strip" aria-label="Messages">
      <div><div className="panel-title">Messages</div><div className="panel-caption">WhatsApp and Smoobu guests</div></div>
      <div className="hh-perf-strip-stats">
        {query.isLoading ? <div><span>Loading…</span></div>
          : !data ? <div><span>Messages could not be loaded</span></div>
            : (
              <>
                {!data.whatsapp.receiving ? <div><span>WhatsApp</span><strong>Not forwarding yet</strong></div>
                  : data.whatsapp.repliesTracked ? <div><span>WhatsApp waiting</span><strong className={data.whatsapp.waiting ? "warn" : "good"}>{data.whatsapp.waiting}</strong></div>
                    : <div><span>WhatsApp today</span><strong>{plural(data.whatsapp.today, "conversation")}</strong></div>}
                <div><span>Smoobu unread</span><strong className={data.smoobu.unreadMessages ? "warn" : ""}>{data.smoobu.error ? "—" : data.smoobu.unreadMessages}</strong></div>
              </>
            )}
      </div>
      <div className="hh-perf-strip-links"><Link href="/messages" className="button">Open messages</Link></div>
    </section>
  );
}
