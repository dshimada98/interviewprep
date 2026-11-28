import { useLayoutEffect, useRef } from 'react';
import type { SectionImprovementInput } from '@workspace/api-client-react';

export type ImprovementDraft = SectionImprovementInput & { key: string };
export const emptyPoint = (): ImprovementDraft => ({ key: crypto.randomUUID(), text: '' });
export const POINT_LONG = 'Please keep each point under 300 characters.';
export const POINT_MANY = "That's a lot of points for one section. Try combining a few.";

export function pointsError(points: ImprovementDraft[]) {
  const nonblank = points.filter(p => p.text.trim());
  if (nonblank.some(p => [...p.text.trim()].length > 300)) return POINT_LONG;
  if (nonblank.length > 15) return POINT_MANY;
  return undefined;
}

export function ImprovementPoints({ sectionId, points, onChange, disabled }: {
  sectionId: number; points: ImprovementDraft[]; onChange: (p: ImprovementDraft[]) => void; disabled?: boolean;
}) {
  const refs = useRef(new Map<string, HTMLTextAreaElement>());
  useLayoutEffect(() => {
    for (const el of refs.current.values()) {
      el.style.height = 'auto';
      el.style.height = `${Math.max(44, el.scrollHeight)}px`;
    }
  }, [points]);
  function add() {
    const point = emptyPoint();
    onChange([...points, point]);
    requestAnimationFrame(() => refs.current.get(point.key)?.focus());
  }
  const error = pointsError(points);
  return (
    <div className="min-w-0 space-y-2" data-testid={`section-improvements-${sectionId}`}>
      <p className="text-xs font-semibold">What to improve</p>
      {points.map((p, i) => {
        const id = `improvement-${sectionId}-${p.key}`;
        const invalid = [...p.text.trim()].length > 300;
        return <div key={p.key} className="flex min-w-0 items-start gap-1">
          <label htmlFor={id} className="sr-only">Improvement point {i + 1}</label>
          <textarea id={id} rows={1} value={p.text} disabled={disabled}
            ref={el => { if (el) refs.current.set(p.key, el); else refs.current.delete(p.key); }}
            onChange={e => onChange(points.map(x => x.key === p.key ? { ...x, text: e.target.value } : x))}
            onKeyDown={e => {
              if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
              e.preventDefault();
              if (i === points.length - 1) add();
              else refs.current.get(points[i + 1].key)?.focus();
            }}
            aria-invalid={invalid || undefined} aria-describedby={error ? `points-error-${sectionId}` : undefined}
            data-testid={`input-section-${sectionId}-point-${i}`}
            className="ip-focus block min-h-11 w-full min-w-0 flex-1 resize-none overflow-hidden rounded-lg border bg-white px-3 py-2 text-base" />
          <button type="button" disabled={disabled} aria-label={`Remove improvement point ${i + 1}`}
            onClick={() => {
              const next = points.filter(x => x.key !== p.key); onChange(next);
              requestAnimationFrame(() => refs.current.get(next[Math.min(i, next.length - 1)]?.key)?.focus());
            }} data-testid={`button-remove-point-${sectionId}-${i}`}
            className="ip-focus grid h-11 w-11 shrink-0 place-items-center rounded-lg text-xl hover:bg-muted">×</button>
        </div>;
      })}
      <button type="button" disabled={disabled} onClick={add} data-testid={`button-add-point-${sectionId}`}
        className="ip-focus min-h-11 rounded-lg border bg-white px-3 text-sm font-semibold">+ Add point</button>
      {error && <p id={`points-error-${sectionId}`} role="alert" className="text-xs font-medium" style={{ color: '#C0392B' }}>{error}</p>}
    </div>
  );
}
