import { MAX_POST_LENGTH } from "./constants.js";

/**
 * Normalizes line endings and collapses excessive blank lines outside fenced
 * code blocks while preserving Mattermost's native GitHub-Flavored Markdown.
 */
export function normalizeMattermostMarkdown(markdown: string): string {
  const fencedBlocks: string[] = [];
  const tokenized = markdown.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, (block) => {
    const token = `@@MM_FENCE_${fencedBlocks.length}@@`;
    fencedBlocks.push(block.replace(/\r\n/g, "\n"));
    return token;
  });

  const normalized = tokenized
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return fencedBlocks.reduce(
    (text, block, idx) => text.replace(`@@MM_FENCE_${idx}@@`, () => block),
    normalized,
  );
}

interface FenceState {
  marker: string; // e.g. "```" or "~~~"
  header: string; // e.g. "```ts"
}

function updateFenceState(chunk: string, initial: FenceState | null): FenceState | null {
  let state = initial;
  for (const line of chunk.split("\n")) {
    const match = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (!match) continue;
    const marker = match[1]!;
    if (!state) {
      state = { marker, header: `${marker}${match[2] ?? ""}` };
    } else if (marker[0] === state.marker[0] && marker.length >= state.marker.length && !match[2]?.trim()) {
      state = null;
    }
  }
  return state;
}

function splitSegmentByLinesOrChars(segment: string, maxLength: number): string[] {
  const lines = segment.split("\n");
  const pieces: string[] = [];
  let current = "";

  const pushCurrent = () => {
    if (current.length > 0) {
      pieces.push(current);
      current = "";
    }
  };

  for (const line of lines) {
    if (line.length > maxLength) {
      pushCurrent();
      for (let i = 0; i < line.length; i += maxLength) {
        pieces.push(line.slice(i, i + maxLength));
      }
      continue;
    }
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length > maxLength) {
      pushCurrent();
      current = line;
    } else {
      current = candidate;
    }
  }
  pushCurrent();
  return pieces;
}

/**
 * Splits a Markdown response into sequential Mattermost post bodies that fit
 * within `maxLength` (default 15,000 chars), closing and reopening any open
 * fenced code blocks across chunk boundaries.
 */
export function splitMattermostMessage(
  markdown: string,
  maxLength: number = MAX_POST_LENGTH,
): string[] {
  const normalized = normalizeMattermostMarkdown(markdown);
  if (!normalized) return [""];
  if (normalized.length <= maxLength) return [normalized];

  // Reserve room for closing/reopening a code fence if a split falls inside one.
  const effectiveMax = Math.max(64, maxLength - 32);
  const paragraphs = normalized.split(/\n{2,}/);
  const rawChunks: string[] = [];
  let current = "";

  for (const paragraph of paragraphs) {
    if (paragraph.length > effectiveMax) {
      if (current) {
        rawChunks.push(current);
        current = "";
      }
      rawChunks.push(...splitSegmentByLinesOrChars(paragraph, effectiveMax));
      continue;
    }
    const candidate = current ? `${current}\n\n${paragraph}` : paragraph;
    if (candidate.length > effectiveMax) {
      rawChunks.push(current);
      current = paragraph;
    } else {
      current = candidate;
    }
  }
  if (current) rawChunks.push(current);

  const balanced: string[] = [];
  let openFence: FenceState | null = null;
  for (const chunk of rawChunks) {
    let text = openFence ? `${openFence.header}\n${chunk}` : chunk;
    const nextFence = updateFenceState(chunk, openFence);
    if (nextFence) {
      text = `${text}\n${nextFence.marker}`;
    }
    openFence = nextFence;
    balanced.push(text);
  }

  return balanced;
}
