// The new text of a streamed tool-call argument fragment, without pinning the whole buffer.
//
// appendToolCallArgumentDelta(existing, incoming) returns `next`: `existing + incoming` for a
// delta, `incoming` itself for a growing snapshot. The part a translator emits is
// `next.slice(existing.length)`, but slicing the grown buffer first flattens it (V8 joins the
// rope `existing + incoming`) and the slice then points into that flat copy, so every emitted
// delta kept a copy of all earlier arguments alive: a long tool call held memory in the square of
// its length. The same text is the tail of the short incoming fragment, so it is taken from
// there; when that tail is shorter than the fragment (a snapshot), it is copied so it does not
// keep the whole snapshot alive.

/** A flat copy of `text` (a slice would keep its parent string alive). */
function detached(text: string): string {
  // Prefixing one character makes a new string; dropping it again leaves a copy of `text` only.
  return text.length < 13 ? text : ` ${text}`.slice(1);
}

/**
 * The text `next` added after the first `existingLength` characters, given the `incoming`
 * fragment appendToolCallArgumentDelta read. Equal to `next.slice(existingLength)`.
 */
export function appendedArgumentText(
  incoming: unknown,
  existingLength: number,
  next: string
): string {
  const grown = next.length - existingLength;
  if (grown <= 0) return "";
  if (typeof incoming === "string" && incoming.length >= grown) {
    return grown === incoming.length ? incoming : detached(incoming.slice(incoming.length - grown));
  }
  // A non-string fragment (an object the upstream sent as arguments) was serialised: no short
  // source to take the tail from.
  return detached(next.slice(existingLength));
}
