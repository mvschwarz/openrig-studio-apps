// Copyright 2026 OpenRig contributors. Licensed under the Apache License, Version 2.0.
// Explicit request protocol; ordinary shared history is never assigned by proximity or prose.
export const REQUEST_ID = /^qitem-\d{14}-[0-9a-f]{16}$/;
export function requestMarker(text) {
  if (typeof text !== "string") return null;
  const match =
    /^Request (qitem-\d{14}-[0-9a-f]{16}) \((new|follow-up)\)\r?\n(?:Message ([A-Za-z0-9_-]{8,80})\r?\n)?(?:Workspace: [^\r\n]*\r?\n)?\r?\n([\s\S]+)$/.exec(
      text,
    );
  return match && match[4].trim()
    ? { id: match[1], kind: match[2], ...(match[3] ? { messageId: match[3] } : {}), text: match[4] }
    : null;
}
export function linkRequestMessages(messages) {
  const turns = new Map();
  let unknownInputTurn = false;
  for (const m of messages) {
    if (m.native?.kind === "context") continue;
    const turn = m.native?.turnId;
    if (m.from === "user" && !turn) unknownInputTurn = true;
    if (!turn) continue;
    if (!turns.has(turn)) turns.set(turn, { markers: [], unlinked: 0, complete: true });
    const group = turns.get(turn);
    group.complete &&= m.native?.turnInputComplete === true;
    if (m.from === "user") {
      const marker = requestMarker(m.text);
      if (marker) group.markers.push(marker);
      else group.unlinked++;
    }
  }
  return messages.map(({ request: previous, ...m }) => {
    const marker = m.from === "user" && m.native?.kind !== "context" ? requestMarker(m.text) : null;
    if (marker)
      return {
        ...m,
        request: {
          id: marker.id,
          kind: marker.kind,
          ...(marker.messageId ? { messageId: marker.messageId } : {}),
          via: "input-marker",
        },
      };
    const group = turns.get(m.native?.turnId);
    // Proven Claude ancestry scopes its own complete prompt; an unrelated older
    // unknown input cannot contaminate it. Codex's existing window guard stays.
    return m.from === "agent" &&
      (!unknownInputTurn || m.native?.turnProof === "claude-parent-chain") &&
      group?.complete &&
      group.markers.length === 1 &&
      group.unlinked === 0
      ? { ...m, request: { id: group.markers[0].id, via: "single-request-turn" } }
      : m;
  });
}
