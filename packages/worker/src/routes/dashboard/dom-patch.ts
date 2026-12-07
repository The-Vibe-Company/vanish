/**
 * In-place DOM patch used by the page's rerenderMain().
 *
 * rerenderMain() patches #main instead of replacing its innerHTML, so nodes
 * that keep their place keep their identity (focus, running animations). An
 * iframe that is never detached never reloads, so the site preview survives
 * search typing, saved settings and timer ticks. Nodes are never moved: a
 * keyed node (data-key) found further on is reached by dropping what sits
 * before it. Form controls are always replaced, exactly as innerHTML would.
 */

export const domPatchScript = String.raw`
  // — In-place DOM patch (rerenderMain) —
  function patchKey(node) {
    return node.nodeType === 1 ? node.getAttribute('data-key') : null;
  }
  function patchSame(a, b) {
    if (a.nodeType !== b.nodeType) return false;
    if (a.nodeType !== 1) return true;
    if (a.tagName !== b.tagName || patchKey(a) !== patchKey(b)) return false;
    if (/^(INPUT|SELECT|TEXTAREA|OPTION)$/.test(a.tagName)) return false;
    return a.tagName !== 'IFRAME' || a.getAttribute('src') === b.getAttribute('src');
  }
  function patchNode(a, b) {
    if (a.nodeType !== 1) {
      if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue;
      return;
    }
    for (var i = a.attributes.length - 1; i >= 0; i--) {
      var name = a.attributes[i].name;
      if (!b.hasAttribute(name)) a.removeAttribute(name);
    }
    for (var j = 0; j < b.attributes.length; j++) {
      var at = b.attributes[j];
      // Re-setting an iframe's src, even to the same URL, reloads it.
      if (a.getAttribute(at.name) !== at.value) a.setAttribute(at.name, at.value);
    }
    if (a.tagName !== 'IFRAME') patchChildren(a, b);
  }
  function patchChildren(from, to) {
    var cur = from.firstChild;
    var next = to.firstChild;
    while (next) {
      var following = next.nextSibling;
      var key = patchKey(next);
      if (key) {
        var match = cur;
        while (match && patchKey(match) !== key) match = match.nextSibling;
        while (match && cur !== match) {
          var drop = cur;
          cur = cur.nextSibling;
          from.removeChild(drop);
        }
      }
      if (cur && patchSame(cur, next)) {
        patchNode(cur, next);
        cur = cur.nextSibling;
      } else if (cur && !patchKey(cur)) {
        var old = cur;
        cur = cur.nextSibling;
        from.replaceChild(next, old);
      } else {
        from.insertBefore(next, cur);
      }
      next = following;
    }
    while (cur) {
      var rest = cur;
      cur = cur.nextSibling;
      from.removeChild(rest);
    }
  }
`;
