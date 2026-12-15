/**
 * 토스 명세(test/fixtures/toss-spec.json, 토스증권 Open API 문서에서 스크립트로 잘라 낸 것) 읽기.
 * 요청·응답마다 필드 이름, 필수 필드, enum 값을 돌려준다. 토스 API 사실은 이 파일에서만 가져온다.
 *
 * 필드 이름: 중첩 객체는 "a.b", 배열 원소는 "a[].b", 성공 응답의 result 가 배열이면 "[].b".
 * 필수: 부모가 있으면 반드시 있는 필드 (그 단계의 required).
 * oneOf/anyOf: {type: 'null'} 은 건너뛰고, 나머지 모양의 필드는 합치고, 필수는 모든 모양에서 필수인 것만, enum 은 합친다.
 */

import { readFileSync } from 'node:fs';

type Json = Record<string, any>;

export interface Shape {
  fields: string[];
  required: string[];
  enums: Record<string, unknown[]>;
}

const DOC: Json = JSON.parse(readFileSync(new URL('./fixtures/toss-spec.json', import.meta.url), 'utf8'));

/** "#/components/schemas/X" → 그 객체 (없으면 undefined) */
export function resolveRef(ref: string): unknown {
  return ref.replace(/^#\//, '').split('/').reduce<any>((o, k) => o?.[k.replace(/~1/g, '/').replace(/~0/g, '~')], DOC);
}

const deref = (s: Json | undefined): Json | undefined => (s && typeof s.$ref === 'string' ? deref(resolveRef(s.$ref) as Json) : s);

/** 한 단계의 모양: 속성(이름 → 스키마), 필수, enum, 배열 원소 */
interface Level {
  props: Map<string, Json>;
  required: Set<string>;
  enum: unknown[] | null;
  items: Json | null;
}

function level(schema: Json | undefined): Level {
  const s = deref(schema) ?? {};
  const out: Level = { props: new Map(), required: new Set(s.required ?? []), enum: s.enum ?? null, items: s.items ?? null };
  for (const [k, v] of Object.entries<Json>(s.properties ?? {})) out.props.set(k, v);
  for (const part of s.allOf ?? []) {
    const l = level(part);
    for (const [k, v] of l.props) out.props.set(k, mergeProp(out.props.get(k), v));
    for (const r of l.required) out.required.add(r);
    out.enum ??= l.enum;
    out.items ??= l.items;
  }
  const variants = [...(s.oneOf ?? []), ...(s.anyOf ?? [])].filter((v: Json) => deref(v)?.type !== 'null').map(level);
  if (variants.length > 0) {
    const common = variants.map((v) => v.required).reduce((a, b) => new Set([...a].filter((x) => b.has(x))));
    for (const v of variants) {
      for (const [k, p] of v.props) out.props.set(k, mergeProp(out.props.get(k), p));
      if (v.enum) out.enum = [...new Set([...(out.enum ?? []), ...v.enum])];
      out.items ??= v.items;
    }
    for (const r of common) out.required.add(r);
  }
  return out;
}

/** 같은 이름이 두 번 나오면 (allOf 의 result 처럼) 설명만 있는 쪽보다 모양이 있는 쪽을 쓰고, 여러 모양이면 oneOf 로 묶는다 */
function mergeProp(a: Json | undefined, b: Json): Json {
  if (!a) return b;
  const shapeless = (s: Json) => Object.keys(s).every((k) => k === 'description' || k === 'example' || k === 'title');
  if (shapeless(a)) return b;
  if (shapeless(b)) return a;
  return { oneOf: [a, b] };
}

function walk(schema: Json | undefined, prefix: string, out: Shape, depth: number): void {
  if (depth > 8) return;
  const l = level(schema);
  if (l.items) walk(l.items, `${prefix}[]`, out, depth + 1);
  for (const [name, prop] of l.props) {
    const path = prefix === '' ? name : `${prefix}.${name}`;
    out.fields.push(path);
    if (l.required.has(name)) out.required.push(path);
    const pl = level(prop);
    if (pl.enum) out.enums[path] = pl.enum;
    if (pl.props.size > 0 || pl.items) walk(prop, path, out, depth + 1);
  }
}

function operation(method: string, path: string): Json {
  const op = DOC.paths?.[path]?.[method.toLowerCase()];
  if (!op) throw new Error(`toss-spec.json 에 ${method} ${path} 가 없습니다`);
  return op;
}

const empty = (): Shape => ({ fields: [], required: [], enums: {} });

/** 성공 응답 envelope ({ result }) 이면 result 를, 아니면 (토큰 응답) 본문 그대로 */
const successBody = (schema: Json | undefined): Json | undefined => level(schema).props.get('result') ?? schema;

export const tossSpec = {
  doc: DOC,

  /** 요청: 매개변수(query·path·header 이름 그대로)와 본문 필드 */
  request(method: string, path: string): Shape {
    const op = operation(method, path);
    const out = empty();
    for (const raw of op.parameters ?? []) {
      const p = deref(raw)!;
      out.fields.push(p.name);
      if (p.required) out.required.push(p.name);
      const l = level(p.schema);
      if (l.enum) out.enums[p.name] = l.enum;
    }
    const content: Json | undefined = op.requestBody?.content;
    const body = content ? (Object.values(content)[0] as Json).schema : undefined;
    if (body) walk(body, '', out, 0);
    return out;
  },

  /** 응답 (기본 200): 성공 envelope 이면 result 의 모양 */
  response(method: string, path: string, status = '200'): Shape {
    const op = operation(method, path);
    const res = deref(op.responses?.[status]);
    if (!res) throw new Error(`toss-spec.json 의 ${method} ${path} 에 ${status} 응답이 없습니다`);
    const schema = (Object.values(res.content ?? {})[0] as Json | undefined)?.schema;
    const out = empty();
    walk(status.startsWith('2') ? successBody(schema) : schema, '', out, 0);
    return out;
  },
};
