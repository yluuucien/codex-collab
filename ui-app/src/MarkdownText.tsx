import React from "react";

interface MarkdownTextProps {
  text: string;
}

function isSafeExternalUrl(raw: string): boolean {
  const trimmed = raw.trim();
  return /^https?:\/\//i.test(trimmed);
}

function renderInline(input: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  // Matches: `code`, [label](url), **bold**, ~~strike~~, *italic*
  const tokenRe = /`([^`\n]+)`|\[([^\]]+)\]\(([^)\s]+|<[^>]+>)\)|\*\*([^*\n]+?)\*\*|~~([^~\n]+?)~~|\*([^*\n]+?)\*/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let part = 0;

  while ((match = tokenRe.exec(input)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(input.slice(lastIndex, match.index));
    }
    const key = `${keyPrefix}-${part++}`;
    if (match[1] !== undefined) {
      nodes.push(
        <code className="md-code" key={key}>
          {match[1]}
        </code>
      );
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const label = match[2];
      const rawUrl = match[3].replace(/^<|>$/g, "");
      if (isSafeExternalUrl(rawUrl)) {
        nodes.push(
          <a
            className="md-link"
            key={key}
            href={rawUrl}
            target="_blank"
            rel="noopener noreferrer"
            title={rawUrl}
          >
            {label}
          </a>
        );
      } else {
        nodes.push(
          <code className="md-code md-ref" key={key} title={rawUrl}>
            {label}
          </code>
        );
      }
    } else if (match[4] !== undefined) {
      nodes.push(<strong key={key}>{renderInline(match[4], `${key}b`)}</strong>);
    } else if (match[5] !== undefined) {
      nodes.push(<del key={key}>{renderInline(match[5], `${key}s`)}</del>);
    } else if (match[6] !== undefined) {
      nodes.push(<em key={key}>{renderInline(match[6], `${key}i`)}</em>);
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < input.length) {
    nodes.push(input.slice(lastIndex));
  }
  return nodes;
}

function splitTableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "\\" && i + 1 < trimmed.length && trimmed[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") || !trimmed.includes("-")) return false;
  const cells = splitTableCells(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

interface FenceOpen {
  markerChar: "`" | "~";
  markerLen: number;
  lang: string;
}

function matchFenceOpen(line: string): FenceOpen | null {
  const m = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  if (!m) return null;
  const marker = m[1];
  const markerChar = marker[0] as "`" | "~";
  const info = m[2] ?? "";
  // CommonMark: backtick fence info strings cannot contain backticks
  if (markerChar === "`" && info.includes("`")) return null;
  const lang = info.trim().split(/\s+/)[0] || "";
  return { markerChar, markerLen: marker.length, lang };
}

function isFenceClose(line: string, fence: FenceOpen): boolean {
  const trimmed = line.replace(/^ {0,3}/, "");
  let count = 0;
  while (count < trimmed.length && trimmed[count] === fence.markerChar) {
    count++;
  }
  return count >= fence.markerLen && trimmed.slice(count).trim() === "";
}

function isHorizontalRule(line: string): boolean {
  return /^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line);
}

function matchHeading(line: string): RegExpMatchArray | null {
  return line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
}

function isTableStart(lines: string[], idx: number): boolean {
  return lines[idx].includes("|") && idx + 1 < lines.length && isTableSeparator(lines[idx + 1]);
}

function isBlockquote(line: string): boolean {
  return /^\s*>\s?/.test(line);
}

function isUnorderedList(line: string): boolean {
  return /^\s*[-*+]\s+/.test(line);
}

function isOrderedList(line: string): boolean {
  return /^\s*\d+\.\s+/.test(line);
}

function isBlockStart(lines: string[], idx: number): boolean {
  const line = lines[idx];
  return (
    matchFenceOpen(line) !== null ||
    isHorizontalRule(line) ||
    matchHeading(line) !== null ||
    isTableStart(lines, idx) ||
    isBlockquote(line) ||
    isUnorderedList(line) ||
    isOrderedList(line)
  );
}

export const MarkdownText: React.FC<MarkdownTextProps> = React.memo(({ text }) => {
  if (!text) return null;
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let bKey = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Skip blank lines
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block (supports 3+ backticks or tildes and info strings with spaces)
    const fence = matchFenceOpen(line);
    if (fence) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !isFenceClose(lines[i], fence)) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(
        <div className="md-pre-wrap" key={`b-${bKey++}`}>
          {fence.lang && <div className="md-pre-lang">{fence.lang}</div>}
          <pre className="md-pre">
            <code>{codeLines.join("\n")}</code>
          </pre>
        </div>
      );
      continue;
    }

    // Horizontal rule
    if (isHorizontalRule(line)) {
      blocks.push(<hr className="md-hr" key={`b-${bKey++}`} />);
      i++;
      continue;
    }

    // Heading
    const heading = matchHeading(line);
    if (heading) {
      const level = Math.min(heading[1].length, 4);
      const content = renderInline(heading[2].trim(), `h-${bKey}`);
      const cls = `md-h md-h${level}`;
      blocks.push(
        <div className={cls} key={`b-${bKey++}`}>
          {content}
        </div>
      );
      i++;
      continue;
    }

    // GFM Table
    if (isTableStart(lines, i)) {
      const headers = splitTableCells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitTableCells(lines[i]));
        i++;
      }
      const tk = bKey++;
      blocks.push(
        <div className="md-table-wrap" key={`b-${tk}`}>
          <table className="md-table">
            <thead>
              <tr>
                {headers.map((h, ci) => (
                  <th key={ci}>{renderInline(h, `th-${tk}-${ci}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={ri}>
                  {headers.map((_, ci) => (
                    <td key={ci}>{renderInline(row[ci] ?? "", `td-${tk}-${ri}-${ci}`)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // Blockquote
    if (isBlockquote(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && isBlockquote(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      const qk = bKey++;
      blocks.push(
        <blockquote className="md-quote" key={`b-${qk}`}>
          {quoteLines.map((ql, qi) => (
            <div key={qi}>{renderInline(ql, `q-${qk}-${qi}`)}</div>
          ))}
        </blockquote>
      );
      continue;
    }

    // Unordered list
    if (isUnorderedList(line)) {
      const items: string[] = [];
      while (i < lines.length && isUnorderedList(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ""));
        i++;
      }
      const lk = bKey++;
      blocks.push(
        <ul className="md-list" key={`b-${lk}`}>
          {items.map((item, idx) => (
            <li key={idx}>{renderInline(item, `ul-${lk}-${idx}`)}</li>
          ))}
        </ul>
      );
      continue;
    }

    // Ordered list
    if (isOrderedList(line)) {
      const items: string[] = [];
      while (i < lines.length && isOrderedList(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
        i++;
      }
      const ok = bKey++;
      blocks.push(
        <ol className="md-list md-olist" key={`b-${ok}`}>
          {items.map((item, idx) => (
            <li key={idx}>{renderInline(item, `ol-${ok}-${idx}`)}</li>
          ))}
        </ol>
      );
      continue;
    }

    // Paragraph (collect consecutive plain lines using shared block-start check + progress guarantee)
    const startI = i;
    const paraLines: string[] = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines, i)) {
      paraLines.push(lines[i]);
      i++;
    }
    if (i === startI) {
      paraLines.push(lines[i]);
      i++;
    }
    const pk = bKey++;
    blocks.push(
      <p className="md-p" key={`b-${pk}`}>
        {paraLines.map((pl, pi) => (
          <React.Fragment key={pi}>
            {pi > 0 && <br />}
            {renderInline(pl, `p-${pk}-${pi}`)}
          </React.Fragment>
        ))}
      </p>
    );
  }

  return <div className="md-body">{blocks}</div>;
});
