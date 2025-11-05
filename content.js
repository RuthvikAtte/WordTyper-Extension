// content.js — listens for start/stop messages and types into focused input or contenteditable (Google Docs)
(() => {
  console.log('WordTyper content script loaded — location:', location.href);

  let controller = null;
  let lastFocused = null;

  document.addEventListener('focusin', (e) => {
    lastFocused = e.target;
  }, true);

  // Utility: random int in [min,max]
  function rand(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
  }

  // Create a floating blinking cursor element and helpers to position it
  function makeCursor() {
    const el = document.createElement('span');
    el.textContent = '|';
    Object.assign(el.style, {
      position: 'absolute',
      zIndex: 2147483647,
      color: 'black',
      background: 'transparent',
      fontFamily: 'monospace',
      fontSize: '16px',
      lineHeight: '1',
      pointerEvents: 'none',
      transition: 'left 0.02s, top 0.02s',
      animation: 'wt-blink 1s steps(2, start) infinite'
    });
    const style = document.createElement('style');
    style.textContent = '@keyframes wt-blink { 50% { opacity: 0; } }';
    document.head.appendChild(style);
    document.body.appendChild(el);
    return el;
  }

  function removeCursor(cur) {
    if (!cur) return;
    if (cur.parentNode) cur.parentNode.removeChild(cur);
  }

  // Approximate caret position for inputs/textareas by measuring text width
  function getInputCaretCoords(inputEl) {
    try {
      const rect = inputEl.getBoundingClientRect();
      const computed = getComputedStyle(inputEl);
      const font = computed.font || `${computed.fontSize} ${computed.fontFamily}`;
      // measure text up to selectionStart
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      ctx.font = font;
      const text = inputEl.value.substring(0, inputEl.selectionStart || inputEl.value.length);
      const measurement = ctx.measureText(text);
      const paddingLeft = parseFloat(computed.paddingLeft || 0);
      const left = rect.left + window.scrollX + paddingLeft + measurement.width - inputEl.scrollLeft;
      const top = rect.top + window.scrollY + 2; // small offset
      return { left, top, height: rect.height };
    } catch (e) {
      return null;
    }
  }

  // Get caret coords for contenteditable using Range.getClientRects
  function getContentEditableCaretCoords() {
    const sel = document.getSelection();
    if (!sel || sel.rangeCount === 0) return null;
    const range = sel.getRangeAt(0).cloneRange();
    range.collapse(true);
    const rects = range.getClientRects();
    if (rects.length > 0) {
      const r = rects[0];
      return { left: r.left + window.scrollX, top: r.top + window.scrollY, height: r.height || 16 };
    }
    return null;
  }

  function describeElement(el) {
    try {
      if (!el) return String(el);
      return {
        tag: el.tagName,
        id: el.id,
        classes: el.className,
        contentEditable: el.isContentEditable,
        role: el.getAttribute && el.getAttribute('role')
      };
    } catch (e) { return String(el); }
  }

  // Random wrong char generator: tries to pick a similar character type
  function randomWrongChar(correct) {
    const letters = 'abcdefghijklmnopqrstuvwxyz';
    const symbols = "!@#$%^&*()_+-=[]{};':\",.<>/?`~";
    if (!correct) return letters.charAt(rand(0, letters.length - 1));
    if (/[a-zA-Z]/.test(correct)) {
      return letters.charAt(rand(0, letters.length - 1));
    }
    if (/\d/.test(correct)) {
      return String.fromCharCode(48 + rand(0, 9));
    }
    if (/\s/.test(correct)) return ' ';
    return symbols.charAt(rand(0, symbols.length - 1));
  }

  // Backspace in input/textarea: delete `count` characters before caret
  function backspaceInInput(el, count) {
    try {
      const end = el.selectionEnd || el.value.length;
      const start = Math.max(0, (el.selectionStart || end) - count);
      el.setRangeText('', start, end, 'end');
      const ev = new InputEvent('input', { data: null, inputType: 'deleteContentBackward', bubbles: true });
      el.dispatchEvent(ev);
      console.debug('WordTyper: backspaceInInput', { start, end });
      return true;
    } catch (e) {
      console.warn('WordTyper: backspaceInInput failed', e);
      return false;
    }
  }

  // Backspace in contenteditable: attempt to delete `count` characters before caret
  function backspaceInContentEditable(count) {
    try {
      const sel = document.getSelection();
      if (!sel || sel.rangeCount === 0) return false;
      const range = sel.getRangeAt(0);
      // create a new range that extends `count` characters back where possible
      const delRange = range.cloneRange();
      // Try to move start back by count within the same container if possible
      if (delRange.startContainer.nodeType === Node.TEXT_NODE) {
        delRange.setStart(delRange.startContainer, Math.max(0, delRange.startOffset - count));
      } else {
        // fallback: try to move to previous text node
        // This is a best-effort approach; complex editors like Docs might not respond
        delRange.setStart(range.startContainer, range.startOffset);
      }
      delRange.deleteContents();
      sel.removeAllRanges();
      sel.addRange(delRange);
      try {
        const ev = new InputEvent('input', { data: null, inputType: 'deleteContentBackward', bubbles: true });
        const editor = findClosestContentEditable(delRange.startContainer);
        if (editor) editor.dispatchEvent(ev); else document.dispatchEvent(ev);
      } catch (e) {
        console.debug('WordTyper: dispatch input after content delete failed', e);
      }
      console.debug('WordTyper: backspaceInContentEditable attempted');
      return true;
    } catch (e) {
      console.warn('WordTyper: backspaceInContentEditable failed', e);
      return false;
    }
  }

  // Try to undo last insertion using execCommand('undo') if available
  function tryUndo() {
    try {
      if (document.queryCommandSupported && document.queryCommandSupported('undo')) {
        const res = document.execCommand('undo');
        console.debug('WordTyper: execCommand undo', res);
        return true;
      }
    } catch (e) {
      console.debug('WordTyper: undo failed', e);
    }
    return false;
  }

  // Insert a single character into inputs/textarea using setRangeText and dispatch InputEvent
  function insertCharIntoInput(el, ch) {
    try {
      el.focus();
      const start = el.selectionStart || el.value.length;
      const end = el.selectionEnd || start;
      el.setRangeText(ch, start, end, 'end');
      // dispatch input event
      const ev = new InputEvent('input', { data: ch, inputType: 'insertText', bubbles: true, cancelable: false });
      el.dispatchEvent(ev);
      console.debug('WordTyper: inserted into input', { ch, start });
      return true;
    } catch (e) {
      console.warn('WordTyper: input insert failed', e);
      return false;
    }
  }

  // Insert a character into contenteditable (Google Docs) using several strategies.
  function insertCharIntoContentEditable(ch) {
    try {
      // Strategy 1: dispatch beforeinput/input events on nearest contenteditable ancestor
      const sel = document.getSelection();
      const editor = findClosestContentEditable(sel && sel.rangeCount ? sel.getRangeAt(0).startContainer : document.activeElement);
      if (editor) {
        // Try dispatching a beforeinput which some editors listen to
        try {
          const before = new InputEvent('beforeinput', { data: ch, inputType: 'insertText', bubbles: true, cancelable: true });
          const accepted = editor.dispatchEvent(before);
          console.debug('WordTyper: dispatched beforeinput on editor, accepted=', accepted, 'ch=', ch);
        } catch (e) {
          console.debug('WordTyper: beforeinput dispatch failed', e);
        }

        // Use execCommand if supported — it's often the most compatible
        try {
          if (document.queryCommandSupported && document.queryCommandSupported('insertText')) {
            const res = document.execCommand('insertText', false, ch);
            console.debug('WordTyper: execCommand insertText result=', res, 'ch=', ch);
            return true;
          }
        } catch (e) {
          console.debug('WordTyper: execCommand failed', e);
        }

        // Strategy 2: Attempt to insert a text node at selection range and dispatch input
        if (sel && sel.rangeCount) {
          const range = sel.getRangeAt(0);
          const textNode = document.createTextNode(ch);
          range.insertNode(textNode);
          range.setStartAfter(textNode);
          range.collapse(true);
          sel.removeAllRanges();
          sel.addRange(range);
          try {
            const ev = new InputEvent('input', { data: ch, inputType: 'insertText', bubbles: true });
            editor.dispatchEvent(ev);
          } catch (e) {
            console.debug('WordTyper: failed to dispatch input after node insertion', e);
          }
          console.debug('WordTyper: inserted text node into editor', ch);
          return true;
        }
      }

      // Strategy 3: fallback to execCommand on document
      try {
        if (document.queryCommandSupported && document.queryCommandSupported('insertText')) {
          document.execCommand('insertText', false, ch);
          console.debug('WordTyper: execCommand(insertText) fallback on document', ch);
          return true;
        }
      } catch (e) {
        console.debug('WordTyper: fallback execCommand failed', e);
      }

      console.warn('WordTyper: no contenteditable target found or insertion methods failed for ch=', ch);
      return false;
    } catch (e) {
      console.warn('WordTyper: contenteditable insert failed unexpected', e);
      return false;
    }
  }

  function findClosestContentEditable(node) {
    let cur = node;
    while (cur) {
      if (cur.nodeType === 1 && cur.isContentEditable) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  // Typing controller class
  class Typer {
    constructor(text, minSpeed = 40, maxSpeed = 180, errorRate = 0) {
      this.errorRate = Number(errorRate) || 0; // percent chance per character to make a mistake
      this.text = text;
      this.min = Math.max(1, Math.min(minSpeed, maxSpeed));
      this.max = Math.max(this.min, maxSpeed);
      this.index = 0;
      this.stopped = false;
      this.cursor = null;
      this.target = null; // element or null
    }

    async start() {
      console.log('WordTyper: starting', { length: this.text.length, min: this.min, max: this.max });
      this.stopped = false;
      this.cursor = makeCursor();

      // Determine target: prefer lastFocused, else activeElement
      const candidate = lastFocused || document.activeElement || document.body;
      // If inside an iframe that is not same-origin, we won't be able to access
      this.target = candidate;

      // Log candidate diagnostics
      try {
        console.debug('WordTyper: candidate element', this.target && describeElement(this.target));
        const sel = document.getSelection();
        if (sel) {
          console.debug('WordTyper: selection rangeCount=', sel.rangeCount);
          if (sel.rangeCount) {
            const r = sel.getRangeAt(0);
            console.debug('WordTyper: selection startContainer=', r.startContainer && r.startContainer.nodeType, 'startOffset=', r.startOffset);
          }
        }
      } catch (e) { console.debug('WordTyper: selection diagnostic failed', e); }

      // If candidate is not an input/textarea or contenteditable, try to find a contenteditable as a fallback
      const isInputLike = this.target && (this.target.tagName === 'INPUT' || this.target.tagName === 'TEXTAREA');
      const isContentEditable = this.target && this.target.isContentEditable;
      if (!isInputLike && !isContentEditable) {
        const fallback = document.querySelector('[contenteditable="true"]') || document.querySelector('[contenteditable]');
        if (fallback) {
          console.debug('WordTyper: using fallback contenteditable', describeElement(fallback));
          this.target = fallback;
        } else {
          console.debug('WordTyper: no obvious editable target found; activeElement:', describeElement(document.activeElement));
        }
      }

      // Focus target when possible
      try { if (this.target && this.target.focus) { this.target.focus(); console.debug('WordTyper: focused target'); } } catch (e) { console.debug('WordTyper: focus failed', e); }

      while (this.index < this.text.length && !this.stopped) {
        const ch = this.text[this.index];

        // Decide whether to make a mistake
        const makeMistake = Math.random() < (this.errorRate / 100);

        // Update cursor position
        this.updateCursor();

        if (makeMistake) {
          // Choose a random wrong char (same type: letter/space/punct)
          const wrong = randomWrongChar(ch);
          console.debug('WordTyper: making mistake', { expected: ch, wrong });

          // Insert wrong char
          let ok = false;
          if (this.target && (this.target.tagName === 'INPUT' || this.target.tagName === 'TEXTAREA')) {
            ok = insertCharIntoInput(this.target, wrong);
          } else {
            ok = insertCharIntoContentEditable(wrong);
          }

          // advance index for the wrong char
          this.index++;

          // small pause to simulate reaction to mistake
          await this.sleep(rand(120, 420));

          if (this.stopped) break;

          // Move caret back to the mistake and delete it
          console.debug('WordTyper: deleting mistake');
          if (this.target && (this.target.tagName === 'INPUT' || this.target.tagName === 'TEXTAREA')) {
            backspaceInInput(this.target, 1);
          } else {
            // For contenteditable try undo or backspace strategy
            const undone = tryUndo();
            if (!undone) {
              backspaceInContentEditable(1);
            }
          }

          // move index back to intended char
          this.index = Math.max(0, this.index - 1);

          // update cursor and retype correct char
          this.updateCursor();
          let reok = false;
          if (this.target && (this.target.tagName === 'INPUT' || this.target.tagName === 'TEXTAREA')) {
            reok = insertCharIntoInput(this.target, ch);
          } else {
            reok = insertCharIntoContentEditable(ch);
          }

          console.debug('WordTyper: retyped', { ch, success: reok });

          // After retyping, advance index
          this.index++;
        } else {
          // Normal insertion
          this.index++;
          let inserted = false;
          if (this.target && (this.target.tagName === 'INPUT' || this.target.tagName === 'TEXTAREA')) {
            inserted = insertCharIntoInput(this.target, ch);
          } else {
            inserted = insertCharIntoContentEditable(ch);
          }

          // After inserting a space, simulate thinking pause
          if (ch === ' ') {
            const pause = rand(100, 600);
            console.debug('WordTyper: word pause', pause);
            await this.sleep(pause);
          }

          if (this.stopped) break;

          const delay = rand(this.min, this.max);
          await this.sleep(delay);
        }
      }

      console.log('WordTyper: finished or stopped', { index: this.index, total: this.text.length });
      removeCursor(this.cursor);
      this.cursor = null;
      this.stopped = true;
    }

    stop() {
      console.log('WordTyper: stop requested');
      this.stopped = true;
      removeCursor(this.cursor);
      this.cursor = null;
    }

    sleep(ms) {
      return new Promise((res) => setTimeout(res, ms));
    }

    updateCursor() {
      if (!this.cursor) return;

      // Try contenteditable caret coords first
      let coords = getContentEditableCaretCoords();
      if (!coords && this.target && (this.target.tagName === 'INPUT' || this.target.tagName === 'TEXTAREA')) {
        coords = getInputCaretCoords(this.target);
      }
      if (!coords) {
        // fallback: position at bottom-right of viewport
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        this.cursor.style.left = (vw - 30) + 'px';
        this.cursor.style.top = (vh - 30) + 'px';
        return;
      }

      const left = Math.round(coords.left);
      const top = Math.round(coords.top);
      this.cursor.style.left = `${left}px`;
      this.cursor.style.top = `${top}px`;
    }
  }

  // Message handling
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    console.log('WordTyper received message', message);
    if (!message || !message.command) return;

    if (message.command === 'start') {
      // stop previous controller if exists
      if (controller) {
        controller.stop();
        controller = null;
      }
      const text = message.text || '';
      const min = parseInt(message.minSpeed, 10) || 40;
      const max = parseInt(message.maxSpeed, 10) || 180;
      const err = parseFloat(message.errorRate || 0) || 0;
      controller = new Typer(text, min, max, err);
      controller.start();
      sendResponse({ status: 'started' });
    } else if (message.command === 'stop') {
      if (controller) {
        controller.stop();
        controller = null;
      }
      sendResponse({ status: 'stopped' });
    }
    // keep sender channel open? not necessary
  });

})();
