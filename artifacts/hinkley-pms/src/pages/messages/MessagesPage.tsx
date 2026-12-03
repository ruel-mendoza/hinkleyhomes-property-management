import { useState, type ReactNode } from "react";
import { Link } from "wouter";
import { Clock, ExternalLink, MessageCircle, MessageSquare, PlugZap } from "lucide-react";
import { getGetMessagesQueryKey, useGetMessages, type Messages, type WhatsappConversation } from "@workspace/api-client-react";
import { errorText } from "@/components/action-modals";
import { WHATSAPP_LINE_LABELS } from "@/lib/whatsapp-lines";
import "./messages.css";

// Messages: WhatsApp conversations on the main number and Ed's number, kept
// apart by number (forwarded by Ed's server to our Supabase receiver) and the
// newest Smoobu guest threads, in one
// place. Read-only: staff reply in the WhatsApp Business app and in Smoobu.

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
          <p className="page-sub">Guest and tenant messages in one place. Replies are sent in WhatsApp and Smoobu.</p>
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
            <SmoobuPanel smoobu={data.smoobu} />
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
            : <ul className="hh-msg-list">{listed.map((conversation) => <WhatsappRow key={conversation.id} conversation={conversation} repliesTracked={inbox.repliesTracked} />)}</ul>}
    </section>
  );
}

const textOf = (message: { preview: string | null; messageType: string }) =>
  message.messageType === "unsupported" ? "A message WhatsApp can't show here (open WhatsApp to see it)"
    : message.messageType === "edit" ? `Edited: ${message.preview ?? "(new text not sent)"}`
      : message.messageType === "reaction" ? `Reacted ${message.preview ?? ""}`.trim()
        : message.preview ?? TYPE_LABELS[message.messageType] ?? "Message";

// Their latest message first, then our reply if it came after, so a reply is
// always read with what it answered. "Show conversation" opens the last few messages.
function WhatsappRow({ conversation, repliesTracked }: { conversation: WhatsappConversation; repliesTracked: boolean }) {
  const [open, setOpen] = useState(false);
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
        {conversation.recent.length > 2 && (
          <button type="button" className="hh-msg-more" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Hide conversation" : `Show conversation (last ${conversation.recent.length})`}</button>
        )}
        {open && (
          <ol className="hh-msg-thread">
            {conversation.recent.map((message, index) => (
              <li key={`${message.at}-${index}`} className={message.direction}>
                <small>{message.direction === "in" ? "They wrote" : "We replied"} · {when(message.at)}</small>
                <span>{textOf(message)}</span>
              </li>
            ))}
          </ol>
        )}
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

function SmoobuPanel({ smoobu }: { smoobu: Messages["smoobu"] }) {
  return (
    <section className="panel hh-msg-panel">
      <div className="panel-head">
        <div><div className="panel-title">Smoobu guests</div><div className="panel-caption">The newest {smoobu.threads.length || ""} Airbnb, Booking.com and direct conversations{smoobu.unreadMessages ? ` · ${smoobu.unreadMessages.toLocaleString("en-GB")} unread` : ""}</div></div>
        <a className="button" href={SMOOBU_URL} target="_blank" rel="noreferrer">Reply in Smoobu <ExternalLink size={13} /></a>
      </div>
      {smoobu.error ? <div className="empty-state"><MessageSquare size={21} /><h3>Smoobu messages could not be loaded</h3><p>{smoobu.error}</p></div>
        : !smoobu.threads.length ? <div className="empty-state"><MessageSquare size={21} /><h3>No guest messages yet</h3></div>
          : (
            <ul className="hh-msg-list">
              {smoobu.threads.map((thread, index) => (
                <li key={thread.bookingId ?? index}>
                  <div>
                    <strong>{thread.guestName ?? "Guest"}</strong>
                    <small>{[thread.apartmentName, thread.lastMessageAt ? new Date(thread.lastMessageAt).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : null].filter(Boolean).join(" · ")}</small>
                    {thread.preview && <p>{thread.preview}</p>}
                  </div>
                </li>
              ))}
            </ul>
          )}
    </section>
  );
}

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
