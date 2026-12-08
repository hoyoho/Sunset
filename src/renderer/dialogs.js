// Keep stacked confirmations above the form that opened them.
window.SunsetDialogs = (() => {
  const stack = [];
  const shell = document.querySelector('.shell');
  const controls = 'button, input, select, textarea, a[href], [tabindex]';
  const top = () => stack.at(-1)?.dialog;

  function focusable(dialog) {
    return [...dialog.querySelectorAll(controls)].filter((node) =>
      node.tabIndex >= 0 && !node.matches(':disabled') && node.getClientRects().length
    );
  }

  function open(dialog) {
    if (!dialog.hidden) return;
    const trigger = document.activeElement;
    stack.push({ dialog, trigger });
    shell.inert = true;
    for (const [index, item] of stack.entries()) {
      item.dialog.inert = item.dialog !== dialog;
      item.dialog.style.zIndex = String(1000 + index);
    }
    dialog.hidden = false;
    focusable(dialog)[0]?.focus();
  }

  function close(dialog) {
    const index = stack.findIndex((item) => item.dialog === dialog);
    if (index < 0) return;
    const wasTop = dialog === top();
    const [{ trigger }] = stack.splice(index, 1);
    dialog.hidden = true;
    dialog.inert = false;
    dialog.style.removeProperty('z-index');
    shell.inert = stack.length > 0;
    if (!wasTop) return;
    const parent = top();
    if (parent) parent.inert = false;
    if (trigger.isConnected && trigger.getClientRects().length && (!parent || parent.contains(trigger))) {
      trigger.focus({ preventScroll: true });
    } else if (parent) {
      focusable(parent)[0]?.focus();
    } else {
      (trigger.closest('.menu')?.querySelector('.menu-trigger') ||
        document.querySelector('.tree-row.active, .sidebar-tab.active'))?.focus({ preventScroll: true });
    }
  }

  document.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) {
      event.stopPropagation();
      return;
    }
    const dialog = top();
    if (!dialog || event.key !== 'Tab') return;
    const nodes = focusable(dialog);
    const edge = event.shiftKey ? nodes[0] : nodes.at(-1);
    if (document.activeElement === edge || !nodes.includes(document.activeElement)) {
      event.preventDefault();
      (event.shiftKey ? nodes.at(-1) : nodes[0])?.focus();
    }
  }, true);

  return { open, close, top };
})();
