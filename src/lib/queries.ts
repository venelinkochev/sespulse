import { sql } from "drizzle-orm";
import { db } from "../db/client";
import { bareAddress } from "./address";

export interface OverviewStats {
  totalSent: number;
  recipientCount: number;
  delivered: number;
  bounced: number;
  // Hard bounces that count toward the AWS bounce rate (see countsAsHardBounce).
  hardBounced: number;
  softBounced: number;
  undeterminedBounced: number;
  // Sends SES refused because the address is on the account-level suppression list.
  suppressedBounced: number;
  complained: number;
  opened: number;
  clicked: number;
  rejected: number;
  deliveryRate: number;
  bounceRate: number;
  // Hard bounces only: the rate AWS measures against its review and pause thresholds.
  hardBounceRate: number;
  complaintRate: number;
  openRate: number;
  clickRate: number;
}

export type Range = "24h" | "7d" | "30d";

function intervalFor(range: Range): string {
  switch (range) {
    case "24h":
      return "24 hours";
    case "7d":
      return "7 days";
    case "30d":
      return "30 days";
  }
}

// A message only counts as "sent" if we captured at least one delivery-
// lifecycle event for it (Send, Delivery, Bounce, Complaint, Reject,
// RenderingFailure, DeliveryDelay). Open and Click are recipient actions
// and can arrive long after SESPulse came online — for messages we never
// saw the Send/Delivery for, counting them would inflate "sent" and push
// open-rate above 100%. This filter is applied to every aggregate query
// so all metrics share the same denominator.
const hasLifecycleEvent = sql`EXISTS (
  SELECT 1 FROM events e2
  WHERE e2.message_id = m.message_id
    AND e2.event_type IN (
      'Send','Delivery','Bounce','Complaint','Reject','RenderingFailure','DeliveryDelay'
    )
)`;

// Multi-recipient sends can produce a Delivery event for one recipient AND
// a Bounce/Complaint/Reject for another, on the same SES messageId. To keep
// delivery + bounce + complaint summing cleanly to 100%, classify such a
// message as bounced/complained/rejected, not delivered.
const hasFailure = sql`EXISTS (
  SELECT 1 FROM events ef
  WHERE ef.message_id = m.message_id
    AND ef.event_type IN ('Bounce','Complaint','Reject')
)`;

// The bounces AWS counts toward the account bounce rate: permanent ones,
// except sends SES refused because the address is on the account-level
// suppression list. Those arrive as Permanent bounces too, but AWS leaves
// them out of Reputation.BounceRate. Bounces from the global suppression list
// (sub-type "Suppressed") do count.
// https://docs.aws.amazon.com/ses/latest/dg/sending-email-suppression-list.html
const isAccountSuppressed = sql`(e.event_type = 'Bounce' AND e.bounce_sub_type = 'OnAccountSuppressionList')`;
const countsAsHardBounce = sql`(
  e.event_type = 'Bounce'
  AND e.bounce_type = 'Permanent'
  AND e.bounce_sub_type IS DISTINCT FROM 'OnAccountSuppressionList'
)`;

export async function getOverview(range: Range): Promise<OverviewStats> {
  const interval = intervalFor(range);
  const rows = await db.execute<{
    sent: string;
    recipients: string;
    delivered: string;
    bounced: string;
    hard_bounced: string;
    soft_bounced: string;
    undetermined_bounced: string;
    suppressed_bounced: string;
    complained: string;
    opened: string;
    clicked: string;
    rejected: string;
  }>(sql`
    WITH msgs AS (
      SELECT m.message_id, m.to_addresses
      FROM messages m
      WHERE m.sent_at >= NOW() - (${interval})::interval
        AND ${hasLifecycleEvent}
    )
    SELECT
      (SELECT COUNT(*) FROM msgs)::text AS sent,
      (SELECT COALESCE(SUM(COALESCE(array_length(to_addresses, 1), 0)), 0) FROM msgs)::text AS recipients,
      COUNT(DISTINCT CASE WHEN e.event_type = 'Delivery' AND NOT ${hasFailure} THEN m.message_id END) AS delivered,
      COUNT(DISTINCT CASE WHEN e.event_type = 'Bounce' THEN m.message_id END) AS bounced,
      COUNT(DISTINCT CASE WHEN ${countsAsHardBounce} THEN m.message_id END) AS hard_bounced,
      COUNT(DISTINCT CASE WHEN e.event_type = 'Bounce' AND e.bounce_type = 'Transient' THEN m.message_id END) AS soft_bounced,
      COUNT(DISTINCT CASE WHEN e.event_type = 'Bounce' AND (e.bounce_type IS NULL OR e.bounce_type = 'Undetermined') THEN m.message_id END) AS undetermined_bounced,
      COUNT(DISTINCT CASE WHEN ${isAccountSuppressed} THEN m.message_id END) AS suppressed_bounced,
      COUNT(DISTINCT CASE WHEN e.event_type = 'Complaint' THEN m.message_id END) AS complained,
      COUNT(DISTINCT CASE WHEN e.event_type = 'Open' THEN m.message_id END) AS opened,
      COUNT(DISTINCT CASE WHEN e.event_type = 'Click' THEN m.message_id END) AS clicked,
      COUNT(DISTINCT CASE WHEN e.event_type = 'Reject' THEN m.message_id END) AS rejected
    FROM msgs m
    LEFT JOIN events e ON e.message_id = m.message_id
  `);

  const r = rows[0] ?? {
    sent: "0",
    recipients: "0",
    delivered: "0",
    bounced: "0",
    hard_bounced: "0",
    soft_bounced: "0",
    undetermined_bounced: "0",
    suppressed_bounced: "0",
    complained: "0",
    opened: "0",
    clicked: "0",
    rejected: "0",
  };
  const totalSent = Number(r.sent);
  const recipientCount = Number(r.recipients);
  const delivered = Number(r.delivered);
  const bounced = Number(r.bounced);
  const hardBounced = Number(r.hard_bounced);
  const softBounced = Number(r.soft_bounced);
  const undeterminedBounced = Number(r.undetermined_bounced);
  const suppressedBounced = Number(r.suppressed_bounced);
  const complained = Number(r.complained);
  const opened = Number(r.opened);
  const clicked = Number(r.clicked);
  const rejected = Number(r.rejected);
  const safe = (n: number, d: number) => (d === 0 ? 0 : (n / d) * 100);
  return {
    totalSent,
    recipientCount,
    delivered,
    bounced,
    hardBounced,
    softBounced,
    undeterminedBounced,
    suppressedBounced,
    complained,
    opened,
    clicked,
    rejected,
    deliveryRate: safe(delivered, totalSent),
    bounceRate: safe(bounced, totalSent),
    hardBounceRate: safe(hardBounced, totalSent),
    complaintRate: safe(complained, totalSent),
    openRate: safe(opened, delivered),
    clickRate: safe(clicked, delivered),
  };
}

export interface DomainRow {
  domain: string;
  sent: number;
  delivered: number;
  bounced: number;
  hardBounced: number;
  softBounced: number;
  suppressedBounced: number;
  complained: number;
  opened: number;
  clicked: number;
  deliveryRate: number;
  bounceRate: number;
  hardBounceRate: number;
  openRate: number;
}

export async function getDomainStats(range: Range): Promise<DomainRow[]> {
  const interval = intervalFor(range);
  const rows = await db.execute<{
    domain: string;
    sent: string;
    delivered: string;
    bounced: string;
    hard_bounced: string;
    soft_bounced: string;
    suppressed_bounced: string;
    complained: string;
    opened: string;
    clicked: string;
  }>(sql`
    SELECT
      m.from_domain AS domain,
      COUNT(DISTINCT m.message_id) AS sent,
      COUNT(DISTINCT CASE WHEN e.event_type = 'Delivery' AND NOT ${hasFailure} THEN m.message_id END) AS delivered,
      COUNT(DISTINCT CASE WHEN e.event_type = 'Bounce' THEN m.message_id END) AS bounced,
      COUNT(DISTINCT CASE WHEN ${countsAsHardBounce} THEN m.message_id END) AS hard_bounced,
      COUNT(DISTINCT CASE WHEN e.event_type = 'Bounce' AND e.bounce_type = 'Transient' THEN m.message_id END) AS soft_bounced,
      COUNT(DISTINCT CASE WHEN ${isAccountSuppressed} THEN m.message_id END) AS suppressed_bounced,
      COUNT(DISTINCT CASE WHEN e.event_type = 'Complaint' THEN m.message_id END) AS complained,
      COUNT(DISTINCT CASE WHEN e.event_type = 'Open' THEN m.message_id END) AS opened,
      COUNT(DISTINCT CASE WHEN e.event_type = 'Click' THEN m.message_id END) AS clicked
    FROM messages m
    LEFT JOIN events e ON e.message_id = m.message_id
    WHERE m.sent_at >= NOW() - (${interval})::interval
      AND ${hasLifecycleEvent}
    GROUP BY m.from_domain
    ORDER BY sent DESC
  `);

  return rows.map((r) => {
    const sent = Number(r.sent);
    const delivered = Number(r.delivered);
    const bounced = Number(r.bounced);
    const hardBounced = Number(r.hard_bounced);
    const softBounced = Number(r.soft_bounced);
    const suppressedBounced = Number(r.suppressed_bounced);
    const complained = Number(r.complained);
    const opened = Number(r.opened);
    const clicked = Number(r.clicked);
    const pct = (n: number, d: number) => (d === 0 ? 0 : (n / d) * 100);
    return {
      domain: r.domain,
      sent,
      delivered,
      bounced,
      hardBounced,
      softBounced,
      suppressedBounced,
      complained,
      opened,
      clicked,
      deliveryRate: pct(delivered, sent),
      bounceRate: pct(bounced, sent),
      hardBounceRate: pct(hardBounced, sent),
      openRate: pct(opened, delivered),
    };
  });
}

export interface LogRow {
  messageId: string;
  fromAddress: string;
  fromDomain: string;
  toAddresses: string[];
  subject: string | null;
  sentAt: Date;
  lastEventType: string | null;
  lastEventAt: Date | null;
  lastBounceType: string | null;
}

export interface LogFilters {
  domain?: string | null;
  eventType?: string | null;
  q?: string | null;
}

// Position after the last row of a batch, for keyset pagination. sentAt is
// Postgres's own text rendering so no sub-millisecond precision is lost.
interface LogCursor {
  sentAt: string;
  messageId: string;
}

async function queryLogs(
  filters: LogFilters,
  limit: number,
  after: LogCursor | null
): Promise<{ rows: LogRow[]; next: LogCursor | null }> {
  const domain = filters.domain ?? null;
  const eventType = filters.eventType ?? null;
  const q = filters.q ? `%${filters.q}%` : null;
  const afterSentAt = after?.sentAt ?? null;
  const afterId = after?.messageId ?? null;

  const rows = await db.execute<{
    message_id: string;
    from_address: string;
    from_domain: string;
    to_addresses: string[];
    subject: string | null;
    sent_at: string;
    sent_at_cursor: string;
    last_event_type: string | null;
    last_event_at: string | null;
    last_bounce_type: string | null;
  }>(sql`
    SELECT
      m.message_id,
      m.from_address,
      m.from_domain,
      m.to_addresses,
      m.subject,
      m.sent_at,
      m.sent_at::text AS sent_at_cursor,
      m.last_event_type,
      m.last_event_at,
      CASE WHEN m.last_event_type = 'Bounce' THEN (
        SELECT e.bounce_type
        FROM events e
        WHERE e.message_id = m.message_id AND e.event_type = 'Bounce'
        ORDER BY e.occurred_at DESC
        LIMIT 1
      ) END AS last_bounce_type
    FROM messages m
    WHERE (${domain}::text IS NULL OR m.from_domain = ${domain})
      AND (${eventType}::text IS NULL OR m.last_event_type = ${eventType})
      AND (
        ${q}::text IS NULL
        OR m.subject ILIKE ${q}
        OR m.from_address ILIKE ${q}
        OR EXISTS (SELECT 1 FROM unnest(m.to_addresses) addr WHERE addr ILIKE ${q})
      )
      AND (
        ${afterSentAt}::timestamptz IS NULL
        OR (m.sent_at, m.message_id) < (${afterSentAt}::timestamptz, ${afterId}::text)
      )
    ORDER BY m.sent_at DESC, m.message_id DESC
    LIMIT ${limit}
  `);

  const last = rows[rows.length - 1];
  return {
    rows: rows.map((r) => ({
      messageId: r.message_id,
      fromAddress: r.from_address,
      fromDomain: r.from_domain,
      toAddresses: r.to_addresses,
      subject: r.subject,
      sentAt: new Date(r.sent_at),
      lastEventType: r.last_event_type,
      lastEventAt: r.last_event_at ? new Date(r.last_event_at) : null,
      lastBounceType: r.last_bounce_type,
    })),
    next:
      rows.length === limit && last
        ? { sentAt: last.sent_at_cursor, messageId: last.message_id }
        : null,
  };
}

export async function getLogs(
  params: LogFilters & { limit?: number }
): Promise<LogRow[]> {
  const limit = Math.min(params.limit ?? 100, 500);
  const { rows } = await queryLogs(params, limit, null);
  return rows;
}

// Every message matching the filters, newest first, fetched in batches so
// large exports never hold the whole result set in memory.
export async function* iterateLogs(
  filters: LogFilters,
  batchSize = 1000
): AsyncGenerator<LogRow[]> {
  let after: LogCursor | null = null;
  do {
    const { rows, next } = await queryLogs(filters, batchSize, after);
    if (rows.length > 0) yield rows;
    after = next;
  } while (after);
}

export async function getMessageWithEvents(messageId: string) {
  const messageRows = await db.execute<{
    message_id: string;
    from_address: string;
    from_domain: string;
    to_addresses: string[];
    subject: string | null;
    sent_at: string;
    last_event_type: string | null;
    configuration_set: string | null;
  }>(sql`SELECT * FROM messages WHERE message_id = ${messageId}`);

  const eventRows = await db.execute<{
    id: number;
    event_type: string;
    occurred_at: string;
    bounce_type: string | null;
    bounce_sub_type: string | null;
    complaint_feedback_type: string | null;
    diagnostic: string | null;
    ip_address: string | null;
    user_agent: string | null;
    link: string | null;
  }>(
    sql`SELECT id, event_type, occurred_at, bounce_type, bounce_sub_type, complaint_feedback_type, diagnostic, ip_address, user_agent, link
        FROM events WHERE message_id = ${messageId} ORDER BY occurred_at ASC`
  );

  return { message: messageRows[0] ?? null, events: eventRows };
}

export interface TimeSeriesPoint {
  bucket: Date;
  sent: number;
  delivered: number;
  bounced: number;
}

export async function getTimeSeries(range: Range): Promise<TimeSeriesPoint[]> {
  const interval = intervalFor(range);
  const bucket = range === "24h" ? "hour" : "day";
  const step = bucket === "hour" ? "1 hour" : "1 day";

  const rows = await db.execute<{
    bucket: string;
    sent: string;
    delivered: string;
    bounced: string;
  }>(sql`
    WITH buckets AS (
      SELECT generate_series(
        date_trunc(${bucket}, NOW() - (${interval})::interval),
        date_trunc(${bucket}, NOW()),
        (${step})::interval
      ) AS bucket
    ),
    data AS (
      SELECT
        date_trunc(${bucket}, m.sent_at) AS bucket,
        COUNT(DISTINCT m.message_id) AS sent,
        COUNT(DISTINCT CASE WHEN e.event_type = 'Delivery' AND NOT ${hasFailure} THEN m.message_id END) AS delivered,
        COUNT(DISTINCT CASE WHEN e.event_type = 'Bounce' THEN m.message_id END) AS bounced
      FROM messages m
      LEFT JOIN events e ON e.message_id = m.message_id
      WHERE m.sent_at >= NOW() - (${interval})::interval
        AND ${hasLifecycleEvent}
      GROUP BY 1
    )
    SELECT
      b.bucket::text AS bucket,
      COALESCE(d.sent, 0)::text AS sent,
      COALESCE(d.delivered, 0)::text AS delivered,
      COALESCE(d.bounced, 0)::text AS bounced
    FROM buckets b
    LEFT JOIN data d ON d.bucket = b.bucket
    ORDER BY b.bucket ASC
  `);

  return rows.map((r) => ({
    bucket: new Date(r.bucket),
    sent: Number(r.sent),
    delivered: Number(r.delivered),
    bounced: Number(r.bounced),
  }));
}

export async function getDistinctDomains(): Promise<string[]> {
  const rows = await db.execute<{ from_domain: string }>(
    sql`SELECT DISTINCT from_domain FROM messages ORDER BY from_domain`
  );
  return rows.map((r) => r.from_domain);
}

// ---------------------------------------------------------------------------
// Recipients
// ---------------------------------------------------------------------------

// Bounce, Complaint, Delivery and DeliveryDelay events list the specific
// recipients they apply to. On a multi-recipient message, only count those
// events for this address if it's actually in that list. Open, Click, Send,
// Reject and RenderingFailure carry no per-recipient info, so they always
// apply. Falls back to "applies" if the payload has no recipient list.
function eventAppliesTo(key: string) {
  return sql`(
    CASE e.event_type
      WHEN 'Bounce' THEN
        e.payload->'bounce'->'bouncedRecipients' IS NULL OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(e.payload->'bounce'->'bouncedRecipients') r
          WHERE sespulse_bare_address(r->>'emailAddress') = ${key})
      WHEN 'Complaint' THEN
        e.payload->'complaint'->'complainedRecipients' IS NULL OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(e.payload->'complaint'->'complainedRecipients') r
          WHERE sespulse_bare_address(r->>'emailAddress') = ${key})
      WHEN 'Delivery' THEN
        e.payload->'delivery'->'recipients' IS NULL OR EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(e.payload->'delivery'->'recipients') r
          WHERE sespulse_bare_address(r) = ${key})
      WHEN 'DeliveryDelay' THEN
        e.payload->'deliveryDelay'->'delayedRecipients' IS NULL OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(e.payload->'deliveryDelay'->'delayedRecipients') r
          WHERE sespulse_bare_address(r->>'emailAddress') = ${key})
      ELSE TRUE
    END
  )`;
}

// The diagnostic for *this* recipient, rather than the first bounced one.
function recipientDiagnostic(key: string) {
  return sql`COALESCE(
    (SELECT r->>'diagnosticCode'
       FROM jsonb_array_elements(e.payload->'bounce'->'bouncedRecipients') r
      WHERE sespulse_bare_address(r->>'emailAddress') = ${key}
      LIMIT 1),
    e.diagnostic
  )`;
}

export interface RecipientSummary {
  address: string;
  messages: number;
  // Messages with at least one delivery-lifecycle event for this address
  // (same denominator rule as the Overview page).
  tracked: number;
  // Delivered and not later bounced/rejected for this address.
  delivered: number;
  hardBounced: number;
  softBounced: number;
  complained: number;
  opened: number;
  clicked: number;
  // Delivered messages that were also opened (numerator of openRate).
  openedDelivered: number;
  // delivered / tracked and openedDelivered / delivered, as percentages;
  // null when the denominator is 0.
  deliveryRate: number | null;
  openRate: number | null;
  firstSentAt: Date | null;
  lastSentAt: Date | null;
  lastBounce: {
    at: Date;
    bounceType: string | null;
    bounceSubType: string | null;
    diagnostic: string | null;
    messageId: string;
  } | null;
  lastComplaintAt: Date | null;
}

export interface RecipientMessageRow {
  messageId: string;
  fromAddress: string;
  subject: string | null;
  sentAt: Date;
  recipientCount: number;
  status: string | null;
  bounceType: string | null;
  diagnostic: string | null;
}

// `address` may be in any form; it's reduced to a bare lowercase key and
// matched against the same normalization of to_addresses (GIN-indexed).
export async function getRecipient(address: string): Promise<{
  summary: RecipientSummary;
  messages: RecipientMessageRow[];
}> {
  const key = bareAddress(address);
  const applies = eventAppliesTo(key);
  const diag = recipientDiagnostic(key);
  const isRecipient = sql`sespulse_bare_addresses(m.to_addresses) @> ARRAY[${key}]::text[]`;

  const [summaryRows, bounceRows, messageRows] = await Promise.all([
    db.execute<{
      messages: string;
      tracked: string;
      first_sent_at: string | null;
      last_sent_at: string | null;
      delivered: string;
      hard_bounced: string;
      soft_bounced: string;
      complained: string;
      opened: string;
      opened_delivered: string;
      clicked: string;
      last_complaint_at: string | null;
    }>(sql`
      WITH msgs AS (
        SELECT m.message_id, m.sent_at
        FROM messages m
        WHERE ${isRecipient}
      ),
      ev AS (
        SELECT e.message_id, e.event_type, e.bounce_type, e.occurred_at
        FROM events e
        JOIN msgs m ON m.message_id = e.message_id
        WHERE ${applies}
      ),
      -- Accepted by the receiving server, then bounced or rejected later:
      -- counted as a failure, not a delivery, as on the Overview page.
      failed AS (
        SELECT DISTINCT message_id FROM ev
        WHERE event_type IN ('Bounce', 'Reject')
      ),
      delivered AS (
        SELECT DISTINCT message_id FROM ev
        WHERE event_type = 'Delivery'
          AND message_id NOT IN (SELECT message_id FROM failed)
      )
      SELECT
        (SELECT COUNT(*) FROM msgs)::text AS messages,
        COUNT(DISTINCT message_id) FILTER (
          WHERE event_type IN ('Send','Delivery','Bounce','Complaint','Reject','RenderingFailure','DeliveryDelay')
        )::text AS tracked,
        (SELECT MIN(sent_at) FROM msgs) AS first_sent_at,
        (SELECT MAX(sent_at) FROM msgs) AS last_sent_at,
        (SELECT COUNT(*) FROM delivered)::text AS delivered,
        COUNT(DISTINCT message_id) FILTER (WHERE event_type = 'Bounce' AND bounce_type = 'Permanent')::text AS hard_bounced,
        COUNT(DISTINCT message_id) FILTER (WHERE event_type = 'Bounce' AND bounce_type IS DISTINCT FROM 'Permanent')::text AS soft_bounced,
        COUNT(DISTINCT message_id) FILTER (WHERE event_type = 'Complaint')::text AS complained,
        COUNT(DISTINCT message_id) FILTER (WHERE event_type = 'Open')::text AS opened,
        COUNT(DISTINCT message_id) FILTER (
          WHERE event_type = 'Open'
            AND message_id IN (SELECT message_id FROM delivered)
        )::text AS opened_delivered,
        COUNT(DISTINCT message_id) FILTER (WHERE event_type = 'Click')::text AS clicked,
        MAX(occurred_at) FILTER (WHERE event_type = 'Complaint') AS last_complaint_at
      FROM ev
    `),
    db.execute<{
      message_id: string;
      occurred_at: string;
      bounce_type: string | null;
      bounce_sub_type: string | null;
      diagnostic: string | null;
    }>(sql`
      SELECT e.message_id, e.occurred_at, e.bounce_type, e.bounce_sub_type, ${diag} AS diagnostic
      FROM events e
      JOIN messages m ON m.message_id = e.message_id
      WHERE ${isRecipient}
        AND e.event_type = 'Bounce'
        AND ${applies}
      ORDER BY e.occurred_at DESC
      LIMIT 1
    `),
    db.execute<{
      message_id: string;
      from_address: string;
      subject: string | null;
      sent_at: string;
      recipient_count: number | null;
      status: string | null;
      bounce_type: string | null;
      diagnostic: string | null;
    }>(sql`
      SELECT
        m.message_id,
        m.from_address,
        m.subject,
        m.sent_at,
        array_length(m.to_addresses, 1) AS recipient_count,
        s.event_type AS status,
        s.bounce_type,
        s.diagnostic
      FROM messages m
      LEFT JOIN LATERAL (
        SELECT e.event_type, e.bounce_type,
          CASE WHEN e.event_type = 'Bounce' THEN ${diag} ELSE e.diagnostic END AS diagnostic
        FROM events e
        WHERE e.message_id = m.message_id AND ${applies}
        ORDER BY e.occurred_at DESC, e.id DESC
        LIMIT 1
      ) s ON TRUE
      WHERE ${isRecipient}
      ORDER BY m.sent_at DESC
      LIMIT 200
    `),
  ]);

  const s = summaryRows[0];
  const b = bounceRows[0];
  const tracked = Number(s?.tracked ?? 0);
  const delivered = Number(s?.delivered ?? 0);
  const openedDelivered = Number(s?.opened_delivered ?? 0);
  const rate = (n: number, d: number) => (d === 0 ? null : (n / d) * 100);
  const d = (v: string | null | undefined) => (v ? new Date(v) : null);
  return {
    summary: {
      address: key,
      messages: Number(s?.messages ?? 0),
      tracked,
      delivered,
      hardBounced: Number(s?.hard_bounced ?? 0),
      softBounced: Number(s?.soft_bounced ?? 0),
      complained: Number(s?.complained ?? 0),
      opened: Number(s?.opened ?? 0),
      openedDelivered,
      clicked: Number(s?.clicked ?? 0),
      deliveryRate: rate(delivered, tracked),
      openRate: rate(openedDelivered, delivered),
      firstSentAt: d(s?.first_sent_at),
      lastSentAt: d(s?.last_sent_at),
      lastComplaintAt: d(s?.last_complaint_at),
      lastBounce: b
        ? {
            at: new Date(b.occurred_at),
            bounceType: b.bounce_type,
            bounceSubType: b.bounce_sub_type,
            diagnostic: b.diagnostic,
            messageId: b.message_id,
          }
        : null,
    },
    messages: messageRows.map((r) => ({
      messageId: r.message_id,
      fromAddress: r.from_address,
      subject: r.subject,
      sentAt: new Date(r.sent_at),
      recipientCount: Number(r.recipient_count ?? 1),
      status: r.status,
      bounceType: r.bounce_type,
      diagnostic: r.diagnostic,
    })),
  };
}

export interface ProblemRecipientRow {
  address: string;
  hardBounces: number;
  softBounces: number;
  complaints: number;
  // Sending domains of the bounced/complained messages, i.e. which
  // project(s) the problem came from.
  fromDomains: string[];
  lastAt: Date;
  lastDiagnostic: string | null;
}

// Recipients that bounced or complained in the window, worst first.
export async function getProblemRecipients(
  range: Range,
  limit = 100
): Promise<ProblemRecipientRow[]> {
  const interval = intervalFor(range);
  const rows = await db.execute<{
    address: string;
    hard_bounces: string;
    soft_bounces: string;
    complaints: string;
    from_domains: string[];
    last_at: string;
    last_diagnostic: string | null;
  }>(sql`
    WITH hits AS (
      SELECT
        sespulse_bare_address(r->>'emailAddress') AS address,
        CASE WHEN e.bounce_type = 'Permanent' THEN 'hard' ELSE 'soft' END AS kind,
        e.occurred_at,
        COALESCE(r->>'diagnosticCode', e.diagnostic) AS diagnostic,
        m.from_domain
      FROM events e
        JOIN messages m ON m.message_id = e.message_id,
        jsonb_array_elements(e.payload->'bounce'->'bouncedRecipients') r
      WHERE e.event_type = 'Bounce'
        AND e.occurred_at >= NOW() - (${interval})::interval
      UNION ALL
      SELECT
        sespulse_bare_address(r->>'emailAddress') AS address,
        'complaint' AS kind,
        e.occurred_at,
        e.complaint_feedback_type AS diagnostic,
        m.from_domain
      FROM events e
        JOIN messages m ON m.message_id = e.message_id,
        jsonb_array_elements(e.payload->'complaint'->'complainedRecipients') r
      WHERE e.event_type = 'Complaint'
        AND e.occurred_at >= NOW() - (${interval})::interval
    )
    SELECT
      address,
      COUNT(*) FILTER (WHERE kind = 'hard')::text AS hard_bounces,
      COUNT(*) FILTER (WHERE kind = 'soft')::text AS soft_bounces,
      COUNT(*) FILTER (WHERE kind = 'complaint')::text AS complaints,
      ARRAY_AGG(DISTINCT from_domain ORDER BY from_domain) AS from_domains,
      MAX(occurred_at) AS last_at,
      (ARRAY_AGG(diagnostic ORDER BY occurred_at DESC))[1] AS last_diagnostic
    FROM hits
    WHERE address IS NOT NULL
    GROUP BY address
    ORDER BY
      COUNT(*) FILTER (WHERE kind = 'complaint') > 0 DESC,
      COUNT(*) FILTER (WHERE kind = 'hard') > 0 DESC,
      MAX(occurred_at) DESC
    LIMIT ${limit}
  `);

  return rows.map((r) => ({
    address: r.address,
    hardBounces: Number(r.hard_bounces),
    softBounces: Number(r.soft_bounces),
    complaints: Number(r.complaints),
    fromDomains: r.from_domains,
    lastAt: new Date(r.last_at),
    lastDiagnostic: r.last_diagnostic,
  }));
}

export interface RecipientSearchRow {
  address: string;
  messages: number;
  lastSentAt: Date;
}

export async function searchRecipients(
  q: string,
  limit = 50
): Promise<RecipientSearchRow[]> {
  const pattern = `%${q.trim()}%`;
  const rows = await db.execute<{
    address: string;
    messages: string;
    last_sent_at: string;
  }>(sql`
    SELECT
      sespulse_bare_address(addr) AS address,
      COUNT(DISTINCT m.message_id)::text AS messages,
      MAX(m.sent_at) AS last_sent_at
    FROM messages m, unnest(m.to_addresses) addr
    WHERE addr ILIKE ${pattern}
    GROUP BY 1
    ORDER BY MAX(m.sent_at) DESC
    LIMIT ${limit}
  `);
  return rows.map((r) => ({
    address: r.address,
    messages: Number(r.messages),
    lastSentAt: new Date(r.last_sent_at),
  }));
}

// ---------------------------------------------------------------------------
// Worker heartbeat
// ---------------------------------------------------------------------------

export interface WorkerHeartbeat {
  lastPollAt: Date;
  lastEventAt: Date | null;
}

export async function getWorkerHeartbeat(): Promise<WorkerHeartbeat | null> {
  const rows = await db.execute<{
    last_poll_at: string;
    last_event_at: string | null;
  }>(sql`SELECT last_poll_at, last_event_at FROM worker_heartbeat WHERE id = 1`);
  const r = rows[0];
  if (!r) return null;
  return {
    lastPollAt: new Date(r.last_poll_at),
    lastEventAt: r.last_event_at ? new Date(r.last_event_at) : null,
  };
}

// How long without a successful SQS poll before the worker is considered
// down. The worker long-polls for 20s, so anything under ~60s is too tight.
// WORKER_STALE_SECONDS=0 disables the check.
export function workerStaleSeconds(): number {
  const raw = process.env.WORKER_STALE_SECONDS;
  if (raw === undefined || raw === "") return 120;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 120;
}
