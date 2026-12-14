// Pure caret-anchored composition for voice dictation: recognized text
// replaces only its own segment at the anchor, leaving the rest untouched.

export function speechSegment(finalText, interimText) {
  return finalText + interimText;
}

export function replaceSpeechSegment(value, anchor, segmentLength, segment) {
  const text = String(value ?? "");
  const start = Math.min(Math.max(0, Math.trunc(anchor) || 0), text.length);
  const previous = Math.min(
    Math.max(0, Math.trunc(segmentLength) || 0),
    text.length - start,
  );
  const next = text.slice(0, start) + segment + text.slice(start + previous);
  return { value: next, segmentLength: segment.length };
}
