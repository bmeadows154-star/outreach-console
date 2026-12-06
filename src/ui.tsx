import type { ReactNode } from "react";
import { STATUS_LABEL } from "../shared/metrics";

export type Act = (
  method: "POST" | "PATCH",
  path: string,
  body?: unknown,
  label?: string,
) => Promise<boolean>;

export function StatusChip({ status }: { status: string }) {
  return <span className={`chip s-${status}`}>{STATUS_LABEL[status] ?? status}</span>;
}

export function ScoreBar({
  label,
  value,
  hint,
  invert = false,
}: {
  label: string;
  value: number;
  hint?: string;
  invert?: boolean;
}) {
  const effective = invert ? 100 - value : value;
  const cls = effective >= 65 ? "good" : effective >= 42 ? "mid" : "bad";
  return (
    <div className="scorebar" title={hint}>
      <div className="scorebar-top">
        <span>{label}</span>
        <b>{Math.round(value)}</b>
      </div>
      <div className="track">
        <i className={cls} style={{ width: `${Math.max(2, Math.min(100, value))}%` }} />
      </div>
    </div>
  );
}

export function Section({
  label,
  meta,
  children,
  tone,
}: {
  label: string;
  meta?: ReactNode;
  children: ReactNode;
  tone?: "warn" | "danger" | "good";
}) {
  return (
    <section className={`card${tone ? ` tone-${tone}` : ""}`}>
      <header className="card-head">
        <h2>{label}</h2>
        {meta ? <div className="card-meta">{meta}</div> : null}
      </header>
      {children}
    </section>
  );
}

function inline(text: string, keyBase: string) {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**")) {
      return <strong key={`${keyBase}-b${i}`}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      return <code key={`${keyBase}-c${i}`}>{part.slice(1, -1)}</code>;
    }
    return <span key={`${keyBase}-t${i}`}>{part}</span>;
  });
}

export function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let list: string[] = [];
  let table: string[][] = [];
  let fence: string[] | null = null;

  const flushList = () => {
    if (!list.length) return;
    blocks.push(
      <ul key={`ul-${blocks.length}`}>
        {list.map((item, i) => (
          <li key={i}>{inline(item, `li-${blocks.length}-${i}`)}</li>
        ))}
      </ul>,
    );
    list = [];
  };

  const flushTable = () => {
    if (!table.length) return;
    const [head, ...rows] = table;
    blocks.push(
      <div className="table-wrap" key={`tb-${blocks.length}`}>
        <table>
          <thead>
            <tr>
              {head.map((cell, i) => (
                <th key={i}>{inline(cell, `th-${i}`)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, r) => (
              <tr key={r}>
                {row.map((cell, c) => (
                  <td key={c}>{inline(cell, `td-${r}-${c}`)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>,
    );
    table = [];
  };

  for (const raw of lines) {
    const line = raw.trimEnd();

    if (fence) {
      if (/^```/.test(line.trim())) {
        blocks.push(
          <pre className="fence" key={`f-${blocks.length}`}>
            <code>{fence.join("\n")}</code>
          </pre>,
        );
        fence = null;
      } else {
        fence.push(raw);
      }
      continue;
    }
    if (/^```/.test(line.trim())) {
      flushList();
      flushTable();
      fence = [];
      continue;
    }

    const isTable = /^\|.*\|\s*$/.test(line.trim());
    if (!isTable) flushTable();

    if (/^\s*[-*]\s+/.test(line)) {
      list.push(line.replace(/^\s*[-*]\s+/, "").replace(/^\[( |x)\]\s*/i, (m) => (m.trim() === "[]" ? "◻ " : "◼ ")));
      continue;
    }
    flushList();

    if (isTable) {
      if (/^\|[\s:|-]+\|$/.test(line.trim())) continue;
      table.push(
        line
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim()),
      );
      continue;
    }

    if (/^#{1,6}\s/.test(line)) {
      const level = (line.match(/^#+/) ?? ["#"])[0].length;
      const content = line.replace(/^#+\s*/, "");
      const Tag = (level === 1 ? "h1" : level === 2 ? "h3" : "h4") as "h1" | "h3" | "h4";
      blocks.push(<Tag key={`h-${blocks.length}`}>{inline(content, `h-${blocks.length}`)}</Tag>);
      continue;
    }

    if (/^>\s?/.test(line)) {
      blocks.push(
        <blockquote key={`q-${blocks.length}`}>{inline(line.replace(/^>\s?/, ""), `q-${blocks.length}`)}</blockquote>,
      );
      continue;
    }

    if (/^---+$/.test(line.trim())) {
      blocks.push(<hr key={`hr-${blocks.length}`} />);
      continue;
    }

    if (!line.trim()) continue;
    blocks.push(<p key={`p-${blocks.length}`}>{inline(line, `p-${blocks.length}`)}</p>);
  }
  flushList();
  flushTable();
  if (fence && fence.length) {
    blocks.push(
      <pre className="fence" key={`f-${blocks.length}`}>
        <code>{fence.join("\n")}</code>
      </pre>,
    );
  }

  return <div className="md">{blocks}</div>;
}
