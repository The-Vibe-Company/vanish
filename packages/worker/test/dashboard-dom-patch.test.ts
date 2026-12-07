import { describe, expect, it } from 'vitest';
import { domPatchScript } from '../src/routes/dashboard/dom-patch.js';

/**
 * A minimal DOM (elements, text, attributes, child mutation) so the real
 * patch script that rerenderMain() runs can be exercised in Node. Every src
 * write on an iframe and every detach of a node is recorded: an iframe that
 * is detached or gets its src set reloads in a browser.
 */
class FakeNode {
  parentNode: FakeElement | null = null;
  detached = 0;
  constructor(public nodeType: number) {}
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.childNodes;
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
}

class FakeText extends FakeNode {
  constructor(public nodeValue: string) { super(3); }
}

class FakeElement extends FakeNode {
  childNodes: FakeNode[] = [];
  private attrs = new Map<string, string>();
  srcWrites = 0;
  constructor(public tagName: string) { super(1); }
  get firstChild(): FakeNode | null { return this.childNodes[0] ?? null; }
  get attributes() { return [...this.attrs].map(([name, value]) => ({ name, value })); }
  getAttribute(name: string) { return this.attrs.has(name) ? this.attrs.get(name)! : null; }
  hasAttribute(name: string) { return this.attrs.has(name); }
  setAttribute(name: string, value: string) {
    if (this.tagName === 'IFRAME' && name === 'src') this.srcWrites++;
    this.attrs.set(name, value);
  }
  removeAttribute(name: string) { this.attrs.delete(name); }
  removeChild(child: FakeNode) {
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = null;
    child.detached++;
    return child;
  }
  insertBefore(child: FakeNode, ref: FakeNode | null) {
    if (child.parentNode) child.parentNode.removeChild(child);
    const at = ref ? this.childNodes.indexOf(ref) : this.childNodes.length;
    this.childNodes.splice(at, 0, child);
    child.parentNode = this;
    return child;
  }
  replaceChild(child: FakeNode, old: FakeNode) {
    this.insertBefore(child, old);
    return this.removeChild(old);
  }
}

type Child = FakeNode | string;
function h(tag: string, attrs: Record<string, string> = {}, children: Child[] = []): FakeElement {
  const el = new FakeElement(tag.toUpperCase());
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const c of children) el.insertBefore(typeof c === 'string' ? new FakeText(c) : c, null);
  el.srcWrites = 0;
  return el;
}

function serialize(node: FakeNode): string {
  if (node instanceof FakeText) return node.nodeValue;
  const el = node as FakeElement;
  const attrs = el.attributes.map(a => ` ${a.name}="${a.value}"`).join('');
  return `<${el.tagName.toLowerCase()}${attrs}>${el.childNodes.map(serialize).join('')}</${el.tagName.toLowerCase()}>`;
}

const { patchChildren } = new Function(`${domPatchScript}; return { patchChildren: patchChildren };`)() as {
  patchChildren(from: FakeElement, to: FakeElement): void;
};

const PREVIEW_SRC = 'https://launch-deck.vanish.sh?frame=0';

function sitesPage(opts: { query: string; rows: string[]; device: string; error?: boolean; src?: string }) {
  const row = (id: string) => h('div', { class: 'site-row', 'data-key': `site-${id}` }, [
    h('button', { class: 'site-main' }, [id]),
    ...(id === 'b'
      ? [h('div', { class: 'site-detail' }, [
          ...(opts.error ? [h('div', { class: 'form-error' }, ['Access failed'])] : []),
          h('div', { class: 'dx-drawer', 'data-key': 'drawer-b' }, [
            h('div', { class: 'dx-pv-stage', 'data-key': 'preview-b' }, [
              h('div', { class: 'dx-pv-device', 'data-device': opts.device }, [
                h('iframe', { src: opts.src || PREVIEW_SRC, sandbox: 'allow-scripts' }),
              ]),
              h('span', { class: 'dx-pv-caption' }, [opts.device]),
            ]),
          ]),
        ])]
      : []),
  ]);
  return h('main', {}, [
    h('div', { class: 'filter-bar' }, [h('input', { 'data-action': 'sites-search', value: opts.query })]),
    h('div', { class: 'sites-grid' }, opts.rows.map(row)),
  ]);
}

function iframeOf(root: FakeElement): FakeElement {
  const walk = (n: FakeNode): FakeElement | null => {
    if (n instanceof FakeElement) {
      if (n.tagName === 'IFRAME') return n;
      for (const c of n.childNodes) { const f = walk(c); if (f) return f; }
    }
    return null;
  };
  return walk(root)!;
}

describe('dashboard in-place patch', () => {
  it('keeps the preview iframe when search typing filters out rows above it', () => {
    const main = sitesPage({ query: '', rows: ['a', 'b', 'c'], device: 'mobile' });
    const frame = iframeOf(main);
    const input = (main.childNodes[0] as FakeElement).childNodes[0];

    const next = sitesPage({ query: 'b', rows: ['b', 'c'], device: 'mobile' });
    const expected = serialize(next);
    patchChildren(main, next);

    expect(serialize(main)).toBe(expected);
    expect(iframeOf(main)).toBe(frame);
    expect(frame.detached).toBe(0);
    expect(frame.srcWrites).toBe(0);
    // Form controls are replaced as innerHTML would, so their state is fresh.
    expect((main.childNodes[0] as FakeElement).childNodes[0]).not.toBe(input);
  });

  it('keeps the iframe when a saved setting changes the device frame or adds an error above it', () => {
    const main = sitesPage({ query: '', rows: ['a', 'b'], device: 'mobile' });
    const frame = iframeOf(main);

    const next = sitesPage({ query: '', rows: ['a', 'b'], device: 'desktop', error: true });
    const expected = serialize(next);
    patchChildren(main, next);

    expect(serialize(main)).toBe(expected);
    expect(iframeOf(main)).toBe(frame);
    expect(frame.detached).toBe(0);
    expect(frame.srcWrites).toBe(0);
  });

  it('replaces the iframe when its page changes', () => {
    const main = sitesPage({ query: '', rows: ['b'], device: 'mobile' });
    const frame = iframeOf(main);

    const next = sitesPage({ query: '', rows: ['b'], device: 'mobile', src: 'https://other.vanish.sh?frame=0' });
    const expected = serialize(next);
    patchChildren(main, next);

    expect(serialize(main)).toBe(expected);
    expect(iframeOf(main)).not.toBe(frame);
  });

  it('matches any new markup, including removed and added rows', () => {
    const main = sitesPage({ query: '', rows: ['a', 'b', 'c'], device: 'none' });
    const next = sitesPage({ query: 'x', rows: ['c', 'd'], device: 'none' });
    const expected = serialize(next);
    patchChildren(main, next);
    expect(serialize(main)).toBe(expected);

    const empty = h('main', {}, [h('div', { class: 'empty subtle' }, ['no sites'])]);
    const emptyExpected = serialize(empty);
    patchChildren(main, empty);
    expect(serialize(main)).toBe(emptyExpected);
  });
});
