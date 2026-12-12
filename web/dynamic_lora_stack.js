import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const MAX_LORAS = 50;
const MAX_PRESET_CHARS = 100000;
const MAX_CHAINED_LORAS = 500;
const MIN_WIDTH = 340;
const NODES = Object.freeze(
    Object.assign(Object.create(null), {
        DynamicLoraLoaderStack: "single",
        DynamicLoraLoaderStackSplit: "split",
    })
);

function pad(i) {
    return String(i).padStart(2, "0");
}

function setWidgetVisible(widget, visible) {
    if (!widget || widget.type === "converted-widget") return false;
    if (!widget._dynOrig) {
        widget._dynOrig = {
            type: widget.type,
            computeSize: widget.computeSize,
            serializeValue: widget.serializeValue,
        };
    }
    const wasHidden = Boolean(widget.hidden);
    const nextHidden = !visible;
    widget.hidden = nextHidden;
    if (widget.options) {
        widget.options.hidden = nextHidden;
    }
    if (visible) {
        widget.type = widget._dynOrig.type;
        widget.computeSize = widget._dynOrig.computeSize;
        if (widget._dynOrig.serializeValue) {
            widget.serializeValue = widget._dynOrig.serializeValue;
        }
    } else {
        widget.type = "hidden";
        widget.computeSize = () => [0, -4];
        const origSerialize = widget._dynOrig.serializeValue;
        widget.serializeValue = function () {
            if (origSerialize) return origSerialize.apply(this || widget, arguments);
            return widget.value;
        };
    }
    return wasHidden !== nextHidden;
}

let activeLoraContext = null;

function isLoraSlotWidget(w) {
    return Boolean(w && typeof w.name === "string" && /^lora_\d+$/.test(w.name));
}

function trackLoraWidgetClick(widget, node, exact = false) {
    if (!isLoraSlotWidget(widget)) return;
    activeLoraContext = {
        widget,
        node,
        value: widget.value,
        exact: Boolean(exact),
        time: Date.now(),
    };
}

function findWidgetAtPos(node, pos) {
    if (!node || !node.widgets) return null;
    let yPos = null;
    if (Array.isArray(pos)) {
        yPos = pos[1];
    } else if (pos && typeof pos.y === "number") {
        yPos = pos.y;
    } else if (pos && typeof pos[1] === "number") {
        yPos = pos[1];
    }
    if (typeof yPos !== "number") return null;

    for (const w of node.widgets) {
        if (!w || w.hidden || w.type === "hidden") continue;
        const wy = w.last_y;
        if (wy != null) {
            const h = (w.computeSize ? w.computeSize()[1] : null) || (typeof LiteGraph !== "undefined" && LiteGraph.NODE_WIDGET_HEIGHT ? LiteGraph.NODE_WIDGET_HEIGHT : 20);
            if (yPos >= wy && yPos <= wy + h) {
                return w;
            }
        }
    }

    // Closest widget fallback if click was near boundary
    let closest = null;
    let minDist = Infinity;
    for (const w of node.widgets) {
        if (!w || w.hidden || w.type === "hidden" || w.last_y == null) continue;
        const h = (w.computeSize ? w.computeSize()[1] : null) || 20;
        const midY = w.last_y + h / 2;
        const dist = Math.abs(yPos - midY);
        if (dist < minDist && dist < 35) {
            minDist = dist;
            closest = w;
        }
    }
    return closest;
}

function getEventGraphPos(event, canvas) {
    if (event && typeof event.canvasX === "number" && typeof event.canvasY === "number") {
        return [event.canvasX, event.canvasY];
    }
    if (event && canvas && typeof canvas.convertEventToCanvasOffset === "function") {
        try {
            const pt = canvas.convertEventToCanvasOffset(event);
            if (pt && typeof pt[0] === "number" && typeof pt[1] === "number") {
                return pt;
            }
        } catch (e) {}
    }
    return null;
}

function isPointInsideNode(node, gx, gy) {
    if (!node || !node.pos || !node.size) return false;
    return (
        gx >= node.pos[0] &&
        gx <= node.pos[0] + node.size[0] &&
        gy >= node.pos[1] &&
        gy <= node.pos[1] + node.size[1]
    );
}

function hookCanvasProcessNodeWidgets() {
    const CanvasClass = typeof LGraphCanvas !== "undefined" ? LGraphCanvas : (app.canvas ? app.canvas.constructor : null);
    if (!CanvasClass || !CanvasClass.prototype || CanvasClass.prototype._dynWidgetHooked) return;
    CanvasClass.prototype._dynWidgetHooked = true;

    const origProcess = CanvasClass.prototype.processNodeWidgets;
    if (origProcess) {
        CanvasClass.prototype.processNodeWidgets = function (node, pos, event, activeWidget) {
            const isClickEvent = !event || (
                event.type !== "pointermove" &&
                event.type !== "mousemove" &&
                event.type !== "wheel" &&
                event.button !== 2
            );
            const isStackNode = Boolean(node && node.widgets && (NODES[node.comfyClass] || NODES[node.type]));

            if (isClickEvent) {
                if (!isStackNode) {
                    // Clicking any other node clears any leftover LoRA context immediately
                    activeLoraContext = null;
                } else {
                    try {
                        let w = activeWidget;
                        if (!w) {
                            const evPos = getEventGraphPos(event, this);
                            const rawY = evPos
                                ? evPos[1]
                                : (Array.isArray(pos) ? pos[1] : (pos && typeof pos.y === "number" ? pos.y : pos?.[1]));
                            if (typeof rawY === "number") {
                                if (node.pos && typeof node.pos[1] === "number") {
                                    w = findWidgetAtPos(node, [0, rawY - node.pos[1]]);
                                }
                                if (!w && !evPos) {
                                    w = findWidgetAtPos(node, [0, rawY]);
                                }
                            }
                        }
                        if (isLoraSlotWidget(w)) {
                            trackLoraWidgetClick(w, node, Boolean(activeWidget));
                        } else {
                            // Clicked a non-LoRA widget on this node -> clear stale slot context
                            activeLoraContext = null;
                        }
                    } catch (e) {}
                }
            }

            try {
                return origProcess.apply(this, arguments);
            } finally {
                if (isClickEvent && event && (event.type === "pointerup" || event.type === "mouseup" || event.type === "click")) {
                    activeLoraContext = null;
                }
            }
        };
    }
}

function setupCanvasClickListener() {
    const canvasEl = app.canvas?.canvas;
    if (!canvasEl || canvasEl._dynListenerHooked) return;
    canvasEl._dynListenerHooked = true;

    const downEvent = typeof PointerEvent !== "undefined" ? "pointerdown" : "mousedown";
    canvasEl.addEventListener(downEvent, (e) => {
        try {
            if (e && e.button === 2) return;
            const canvas = app.canvas;
            if (!canvas) return;
            // Use live event-to-canvas coordinates (never stale canvas.graph_mouse in capture phase)
            const gm = getEventGraphPos(e, canvas);
            if (!gm) return;

            const nodes = canvas.graph?._nodes;
            if (!nodes) return;
            let matchedLora = false;
            for (let i = nodes.length - 1; i >= 0; i--) {
                const node = nodes[i];
                if (!node || !isPointInsideNode(node, gm[0], gm[1])) continue;
                if (NODES[node.comfyClass] || NODES[node.type]) {
                    const localY = gm[1] - node.pos[1];
                    const w = findWidgetAtPos(node, [0, localY]);
                    if (isLoraSlotWidget(w)) {
                        trackLoraWidgetClick(w, node);
                        matchedLora = true;
                    }
                }
                break;
            }
            if (!matchedLora) {
                activeLoraContext = null;
            }
        } catch (err) {}
    }, true);
}

function hookLoraWidget(widget, node) {
    if (!widget || widget._dynFocusHooked) return;
    widget._dynFocusHooked = true;

    if (typeof widget.onClick === "function") {
        const origOnClick = widget.onClick;
        widget.onClick = function () {
            trackLoraWidgetClick(widget, node, true);
            try {
                return origOnClick.apply(this, arguments);
            } finally {
                activeLoraContext = null;
            }
        };
    }

    if (typeof widget.mouse === "function") {
        const origMouse = widget.mouse;
        widget.mouse = function (event, pos, nodeRef) {
            const isClick =
                !event ||
                (event.type !== "pointermove" &&
                    event.type !== "mousemove" &&
                    event.type !== "wheel" &&
                    event.button !== 2);
            if (isClick) {
                trackLoraWidgetClick(widget, nodeRef || node, true);
            }
            try {
                return origMouse.apply(this, arguments);
            } finally {
                if (isClick && event && (event.type === "pointerup" || event.type === "mouseup" || event.type === "click")) {
                    activeLoraContext = null;
                }
            }
        };
    }
}

let highlightStylesInjected = false;

function injectHighlightStyles() {
    if (typeof document === "undefined") return;
    const styleId = "dyn-lora-stack-menu-styles";
    try {
        if (document.getElementById(styleId)) {
            highlightStylesInjected = true;
            return;
        }
        highlightStylesInjected = false;
        const style = document.createElement("style");
        style.id = styleId;
        style.textContent = `
            .litecontextmenu .litemenu-entry.dyn-selected {
                background-color: #2563eb !important;
                color: #ffffff !important;
                font-weight: 600 !important;
                border-left: 4px solid #60a5fa !important;
                padding-left: 8px !important;
            }
            .litecontextmenu .litemenu-entry.dyn-selected * {
                color: #ffffff !important;
            }
            .litecontextmenu .litemenu-entry.dyn-selected:hover {
                background-color: #1d4ed8 !important;
                color: #ffffff !important;
            }
            .litecontextmenu .litemenu-entry.dyn-selected::before {
                content: none !important;
                display: none !important;
            }
        `;
        document.head.appendChild(style);
        highlightStylesInjected = true;
    } catch (e) {}
}

function getElementTextOrValue(el) {
    if (!el) return "";
    let val = "";
    if (typeof el.value === "string") {
        val = el.value;
    } else if (el.value && typeof el.value === "object") {
        val = el.value.value || el.value.content || "";
    }
    if (!val && el.dataset && typeof el.dataset.value === "string") {
        val = el.dataset.value;
    }
    if (!val && typeof el.textContent === "string") {
        val = el.textContent;
    }
    return String(val || "").trim();
}

const _EXT_RE = /\.(safetensors|pt|ckpt|bin)$/i;
const _FOREIGN_HIGHLIGHT_SELECTOR = [
    ".litemenu-entry[class*='select']",
    ".litemenu-entry[class*='highlight']",
    ".litemenu-entry[class*='active']",
    ".litemenu-entry[class*='focus']",
    ".litemenu-entry[aria-selected='true']",
    ".litemenu-entry[data-selected='true']",
    ".litemenu-entry[style*='background-color']",
    ".litemenu-entry[style*='background:']",
].join(", ");

const _FOREIGN_CLASS_RE = /(?:select|highlight|active|focus)/i;

function removeHighlightClasses(el) {
    if (!el || !el.classList) return;
    if (typeof el.classList[Symbol.iterator] === "function") {
        const toRemove = [];
        for (const cls of el.classList) {
            if (_FOREIGN_CLASS_RE.test(cls)) {
                toRemove.push(cls);
            }
        }
        if (toRemove.length) {
            el.classList.remove(...toRemove);
        }
    } else {
        el.classList.remove(
            "dyn-selected",
            "selected",
            "highlighted",
            "active",
            "focused",
            "litemenu-entry-selected",
            "comfy-context-menu-selected",
            "is-selected"
        );
    }
}

function clearEntryHighlight(el) {
    if (!el) return;
    removeHighlightClasses(el);
    try {
        el.removeAttribute?.("aria-selected");
        el.removeAttribute?.("data-selected");
        el.style.removeProperty("background-color");
        if (!el.style.backgroundImage) {
            el.style.removeProperty("background");
        }
        el.style.removeProperty("color");
        el.style.removeProperty("font-weight");
        el.style.removeProperty("border-left");
        el.style.removeProperty("padding-left");
    } catch (e) {}
}

function hasDynBlueStyle(el) {
    if (!el || !el.classList || !el.classList.contains("dyn-selected")) return false;
    try {
        if (typeof el.style?.getPropertyValue !== "function") return true;
        const bg = (el.style.getPropertyValue("background-color") || "").trim().toLowerCase();
        const color = (el.style.getPropertyValue("color") || "").trim().toLowerCase();
        const bgPrio =
            typeof el.style.getPropertyPriority === "function"
                ? el.style.getPropertyPriority("background-color")
                : "important";
        const colorPrio =
            typeof el.style.getPropertyPriority === "function"
                ? el.style.getPropertyPriority("color")
                : "important";
        const isBlue = bg === "#2563eb" || bg.replace(/\s+/g, "") === "rgb(37,99,235)";
        const isWhite = color === "#ffffff" || color === "#fff" || color.replace(/\s+/g, "") === "rgb(255,255,255)";
        return isBlue && isWhite && bgPrio === "important" && colorPrio === "important";
    } catch (e) {
        return true;
    }
}

function isUserFilteringOrNavigating(menu, root) {
    if (menu && menu._dynUserInteracted) return true;
    try {
        const filterInput = root?.querySelector?.("input");
        if (filterInput && typeof filterInput.value === "string" && filterInput.value.length > 0) {
            return true;
        }
    } catch (e) {}
    return false;
}

function clearForeignHighlights(root, targetEntry) {
    if (!root || typeof root.querySelectorAll !== "function") return;
    try {
        const flagged = root.querySelectorAll(_FOREIGN_HIGHLIGHT_SELECTOR);
        for (const el of flagged) {
            if (el !== targetEntry) {
                clearEntryHighlight(el);
            }
        }
    } catch (e) {}
}

function findScrollParent(targetEntry, root) {
    let scrollParent = targetEntry?.parentElement;
    while (scrollParent && scrollParent !== document.body && scrollParent !== root) {
        try {
            const overflowY = window.getComputedStyle(scrollParent).overflowY;
            if (overflowY === "auto" || overflowY === "scroll") {
                break;
            }
        } catch (e) {
            break;
        }
        scrollParent = scrollParent.parentElement;
    }
    if (!scrollParent || scrollParent === document.body) {
        scrollParent = root;
    }
    return scrollParent;
}

function isEntryVisibleInScroll(entry, container) {
    if (!entry || !container) return false;
    if (!(container.scrollHeight > container.clientHeight)) return true;
    try {
        if (
            typeof entry.getBoundingClientRect === "function" &&
            typeof container.getBoundingClientRect === "function"
        ) {
            const er = entry.getBoundingClientRect();
            const cr = container.getBoundingClientRect();
            if (cr.height > 0 && er.height > 0) {
                return er.top >= cr.top && er.bottom <= cr.bottom;
            }
        }
    } catch (e) {}
    const top = entry.offsetTop;
    const height = entry.offsetHeight || 20;
    const viewTop = container.scrollTop;
    return top >= viewTop && top + height <= viewTop + container.clientHeight;
}

function focusSelectedOption(menu, targetValue, isRetry = false) {
    if (!menu || !menu.root) return;
    const root = menu.root;
    if (isRetry && root.isConnected === false) return;
    if (isRetry && isUserFilteringOrNavigating(menu, root)) return;

    const targetStr = targetValue != null ? String(targetValue).trim() : "";
    if (!targetStr || targetStr.toLowerCase() === "none") {
        // Still strip ComfyUI's stale Slot-1 grey highlight inside a "None" LoRA slot dropdown
        clearForeignHighlights(root, null);
        return;
    }

    try {
        injectHighlightStyles();

        let targetEntry = null;
        if (
            isRetry &&
            menu._dynFocusedEntry &&
            menu._dynFocusedEntry.isConnected !== false &&
            root.contains(menu._dynFocusedEntry)
        ) {
            targetEntry = menu._dynFocusedEntry;
        } else {
            let entries = root.querySelectorAll(".litemenu-entry");
            if (!entries || entries.length === 0) {
                entries = root.querySelectorAll("[data-value], li, div");
            }
            if (!entries || entries.length === 0) return;

            const targetNorm = targetStr.replace(/\\/g, "/").toLowerCase();
            const targetNormNoExt = targetNorm.replace(_EXT_RE, "");
            const targetSlashSuffix = "/" + targetNorm;
            const targetNoExtSlashSuffix = "/" + targetNormNoExt;
            const targetBase = targetNormNoExt.split("/").pop();

            let noExtMatch = null;
            let subpathMatch = null;
            let baseMatch = null;

            // Single-pass matching preserving 4-tier priority: exact -> no-ext -> subpath -> basename
            for (const el of entries) {
                const rawVal = getElementTextOrValue(el);
                if (!rawVal) continue;
                const textNorm = rawVal.replace(/\\/g, "/").toLowerCase();
                if (textNorm === targetNorm) {
                    targetEntry = el;
                    break;
                }
                if (!noExtMatch) {
                    const textNormNoExt = textNorm.replace(_EXT_RE, "");
                    if (textNormNoExt === targetNormNoExt) {
                        noExtMatch = el;
                    } else if (
                        !subpathMatch &&
                        (textNorm.endsWith(targetSlashSuffix) ||
                            targetNorm.endsWith("/" + textNorm) ||
                            textNormNoExt.endsWith(targetNoExtSlashSuffix) ||
                            targetNormNoExt.endsWith("/" + textNormNoExt))
                    ) {
                        subpathMatch = el;
                    } else if (!subpathMatch && !baseMatch && targetBase) {
                        const valBase = textNormNoExt.split("/").pop();
                        if (valBase === targetBase) {
                            baseMatch = el;
                        }
                    }
                }
            }

            if (!targetEntry) {
                targetEntry = noExtMatch || subpathMatch || baseMatch;
            }
        }

        if (targetEntry) {
            // Always clear any foreign grey/selected highlight on other rows (e.g. ComfyUI's contextMenuFilter marking Slot 1)
            clearForeignHighlights(root, targetEntry);

            const alreadyHighlighted = hasDynBlueStyle(targetEntry);
            const scrollParent = findScrollParent(targetEntry, root);

            // Fast path on retries: if blue style is intact and entry is still visible in scroll viewport, skip DOM writes & reflow
            if (isRetry && menu._dynScrolledAfterLayout && alreadyHighlighted && isEntryVisibleInScroll(targetEntry, scrollParent)) {
                return;
            }

            // Scroll target into view
            if (scrollParent && scrollParent.scrollHeight > scrollParent.clientHeight) {
                const targetTop = targetEntry.offsetTop;
                const parentHeight = scrollParent.clientHeight;
                scrollParent.scrollTop = Math.max(0, targetTop - parentHeight / 2);
            }

            if (typeof targetEntry.scrollIntoView === "function") {
                targetEntry.scrollIntoView({
                    block: "center",
                    inline: "nearest",
                    behavior: "auto",
                });
            }

            if (!alreadyHighlighted) {
                // Remove native highlight classes so ComfyUI's grey highlight and checkmark don't clash
                removeHighlightClasses(targetEntry);
                targetEntry.classList.add("dyn-selected");
                try {
                    targetEntry.removeAttribute?.("aria-selected");
                    targetEntry.removeAttribute?.("data-selected");
                    if (!targetEntry.style.backgroundImage) {
                        targetEntry.style.removeProperty("background");
                    }
                    targetEntry.style.setProperty("background-color", "#2563eb", "important");
                    targetEntry.style.setProperty("color", "#ffffff", "important");
                    targetEntry.style.setProperty("font-weight", "600", "important");
                    targetEntry.style.setProperty("border-left", "4px solid #60a5fa", "important");
                    targetEntry.style.setProperty("padding-left", "8px", "important");
                    const children = targetEntry.querySelectorAll("*");
                    for (const child of children) {
                        child.style.setProperty("color", "#ffffff", "important");
                    }
                } catch (e) {}
            }

            menu._dynFocusedEntry = targetEntry;
            if (isRetry && (root.offsetHeight !== 0 || (scrollParent && scrollParent.scrollHeight > scrollParent.clientHeight))) {
                menu._dynScrolledAfterLayout = true;
            }

            if (typeof targetEntry.focus === "function") {
                try {
                    targetEntry.focus();
                } catch (e) {}
            }
        }
    } catch (e) {
        // if cannot find make it no error
    }
}

let _dynActiveContextMenuWrapper = null;

function installContextMenuFocusHook() {
    if (typeof LiteGraph === "undefined" || !LiteGraph.ContextMenu) {
        return;
    }
    if (LiteGraph.ContextMenu === _dynActiveContextMenuWrapper) {
        return;
    }

    const OrigContextMenu = LiteGraph.ContextMenu;
    function DynContextMenu(values, options, windowRef) {
        let instance;
        try {
            instance = Reflect.construct(OrigContextMenu, [values, options, windowRef], DynContextMenu);
        } catch (e) {
            instance = new OrigContextMenu(values, options, windowRef);
        }

        // If another extension (e.g. ComfyUI contextMenuFilter) wrapped ContextMenu after our
        // top-level load and setup()/nodeCreated() re-wrapped outside it, only run the outermost wrapper.
        if (DynContextMenu !== _dynActiveContextMenuWrapper) {
            return instance;
        }

        try {
            const isRightClick = options?.event?.button === 2;
            let targetValue = null;
            const canvas = app.canvas || (typeof LGraphCanvas !== "undefined" && LGraphCanvas.active_canvas);
            const evPos = options?.event ? getEventGraphPos(options.event, canvas) : null;

            if (!isRightClick && activeLoraContext && (Date.now() - activeLoraContext.time < 1500)) {
                const ctx = activeLoraContext;
                activeLoraContext = null;
                let resolvedWidget = ctx.widget;
                // When context did not come from an exact widget.onClick/mouse hook, cross-check click coordinates
                if (!ctx.exact && evPos && ctx.node && ctx.node.pos && ctx.node.size) {
                    if (!isPointInsideNode(ctx.node, evPos[0], evPos[1])) {
                        resolvedWidget = null;
                    } else {
                        const clickWidget = findWidgetAtPos(ctx.node, [0, evPos[1] - ctx.node.pos[1]]);
                        if (clickWidget) {
                            resolvedWidget = isLoraSlotWidget(clickWidget) ? clickWidget : null;
                        }
                    }
                }
                if (isLoraSlotWidget(resolvedWidget)) {
                    targetValue = resolvedWidget.value;
                }
            } else {
                activeLoraContext = null;
            }

            if (targetValue === null && !isRightClick && options && options.event) {
                const gm = evPos || canvas?.graph_mouse;
                if (gm) {
                    let currNode = null;
                    const candidates = [canvas?.current_node, canvas?.node_over];
                    if (canvas?.selected_nodes) {
                        const sel = Array.isArray(canvas.selected_nodes)
                            ? canvas.selected_nodes
                            : Object.values(canvas.selected_nodes);
                        candidates.push(...sel);
                    }
                    for (const cand of candidates) {
                        if (cand && (NODES[cand.comfyClass] || NODES[cand.type]) && isPointInsideNode(cand, gm[0], gm[1])) {
                            currNode = cand;
                            break;
                        }
                    }
                    if (currNode) {
                        const localY = gm[1] - currNode.pos[1];
                        const w = findWidgetAtPos(currNode, [0, localY]);
                        if (isLoraSlotWidget(w)) {
                            targetValue = w.value;
                        }
                    }
                }
            }

            if (targetValue !== null && !instance?._dynFocusApplied) {
                if (instance) instance._dynFocusApplied = true;
                if (instance?.root && typeof instance.root.addEventListener === "function") {
                    instance.root.addEventListener(
                        "keydown",
                        (e) => {
                            if (e && (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Tab")) {
                                instance._dynUserInteracted = true;
                            }
                        },
                        true
                    );
                }
                focusSelectedOption(instance, targetValue, false);
                requestAnimationFrame(() => {
                    try {
                        if (instance?.root?.isConnected !== false) {
                            focusSelectedOption(instance, targetValue, true);
                        }
                    } catch (e) {}
                });
                setTimeout(() => {
                    try {
                        if (instance?.root?.isConnected !== false) {
                            focusSelectedOption(instance, targetValue, true);
                        }
                    } catch (e) {}
                }, 50);
                setTimeout(() => {
                    try {
                        if (instance?.root?.isConnected !== false) {
                            focusSelectedOption(instance, targetValue, true);
                        }
                    } catch (e) {}
                }, 150);
            }
        } catch (e) {
            // if cannot find make it no error
        }

        return instance;
    }

    DynContextMenu.prototype = OrigContextMenu.prototype;
    Object.setPrototypeOf(DynContextMenu, OrigContextMenu);
    DynContextMenu._dynFocusHooked = true;
    _dynActiveContextMenuWrapper = DynContextMenu;
    LiteGraph.ContextMenu = DynContextMenu;
}

try {
    injectHighlightStyles();
    installContextMenuFocusHook();
    hookCanvasProcessNodeWidgets();
    setupCanvasClickListener();
} catch (e) {}

function roundStrength(val) {
    const num = typeof val === "number" ? val : parseFloat(val);
    if (!Number.isFinite(num)) return val;
    const clamped = Math.max(-100, Math.min(100, num));
    const rounded = Number(clamped.toFixed(2));
    return rounded === 0 ? 0 : rounded;
}

function notifyNodeWidgetChanged(node, widget, oldVal) {
    if (!node || !widget || widget._dynNotifyingChange) return;
    if (typeof node.onWidgetChanged === "function") {
        widget._dynNotifyingChange = true;
        try {
            node.onWidgetChanged(widget.name, widget.value, oldVal, widget);
        } catch (e) {
        } finally {
            widget._dynNotifyingChange = false;
        }
    }
}

function hookStrengthWidget(widget, node) {
    if (!widget) return;
    widget._dynNodeRef = node || widget._dynNodeRef;
    if (widget.options) {
        widget.options.round = 0.01;
        widget.options.precision = 2;
    }
    const initRounded = roundStrength(widget.value);
    if (typeof initRounded === "number" && Number.isFinite(initRounded) && widget.value !== initRounded) {
        const prev = widget.value;
        widget.value = initRounded;
        notifyNodeWidgetChanged(widget._dynNodeRef, widget, prev);
    }
    if (widget._dynStrengthHooked) return;
    widget._dynStrengthHooked = true;

    const origCallback = widget.callback;
    widget.callback = function (value, ...rest) {
        const rawInput = value !== undefined ? value : widget.value;
        const rounded = roundStrength(rawInput);
        if (typeof rounded === "number" && Number.isFinite(rounded)) {
            widget.value = rounded;
            value = rounded;
            if (rawInput !== rounded) {
                Promise.resolve().then(() => {
                    const currentRounded = roundStrength(widget.value);
                    if (typeof currentRounded === "number" && Number.isFinite(currentRounded)) {
                        if (widget.value !== currentRounded) {
                            widget.value = currentRounded;
                        }
                        notifyNodeWidgetChanged(widget._dynNodeRef, widget, rawInput);
                    }
                });
            }
        }
        if (origCallback) {
            return origCallback.call(this || widget, value, ...rest);
        }
    };

    const origSerialize = widget.serializeValue;
    widget.serializeValue = function () {
        const raw = origSerialize ? origSerialize.apply(this || widget, arguments) : widget.value;
        const rounded = roundStrength(raw);
        if (typeof rounded === "number" && Number.isFinite(rounded)) {
            if (widget.value !== rounded) {
                const prev = widget.value;
                widget.value = rounded;
                notifyNodeWidgetChanged(widget._dynNodeRef, widget, prev);
            }
            return rounded;
        }
        return raw;
    };
}

function normalizeCount(val) {
    const num = typeof val === "number" ? val : parseFloat(val);
    if (!Number.isFinite(num)) return 5;
    return Math.max(1, Math.min(MAX_LORAS, Math.round(num)));
}

function getVisibleSlotCount(node) {
    const countWidget = node?.widgets?.find((w) => w && w.name === "lora_count");
    return normalizeCount(countWidget?.value);
}

function syncToggleAllState(node) {
    if (!node || !node.widgets) return;
    const toggleWidget = node.widgets.find((w) => w && w.name === "toggle_all");
    if (!toggleWidget) return;
    const count = getVisibleSlotCount(node);
    let anyEnabled = false;
    for (let i = 1; i <= count; i++) {
        const n = pad(i);
        const enabledWidget = node.widgets.find((w) => w && w.name === `enabled_${n}`);
        if (enabledWidget && Boolean(enabledWidget.value)) {
            anyEnabled = true;
            break;
        }
    }
    if (Boolean(toggleWidget.value) === anyEnabled) return;
    node._dynSyncingToggleAll = true;
    try {
        const oldVal = toggleWidget.value;
        toggleWidget.value = anyEnabled;
        if (typeof toggleWidget.callback === "function") {
            toggleWidget.callback.call(toggleWidget, anyEnabled);
        }
        notifyNodeWidgetChanged(node, toggleWidget, oldVal);
    } finally {
        node._dynSyncingToggleAll = false;
    }
}

function setAllVisibleSlotsEnabled(node, targetState) {
    if (!node || !node.widgets) return;
    const count = getVisibleSlotCount(node);
    const nextVal = Boolean(targetState);
    node._dynBatchToggling = true;
    try {
        for (let i = 1; i <= count; i++) {
            const n = pad(i);
            const enabledWidget = node.widgets.find((w) => w && w.name === `enabled_${n}`);
            if (enabledWidget && Boolean(enabledWidget.value) !== nextVal) {
                const oldVal = enabledWidget.value;
                enabledWidget.value = nextVal;
                if (typeof enabledWidget.callback === "function") {
                    enabledWidget.callback.call(enabledWidget, nextVal);
                }
                notifyNodeWidgetChanged(node, enabledWidget, oldVal);
            }
        }
    } finally {
        node._dynBatchToggling = false;
    }
    syncToggleAllState(node);
    node.setDirtyCanvas?.(true, true);
    app.canvas?.setDirty(true, true);
}

function hookEnabledWidget(widget, node) {
    if (!widget || widget._dynEnabledHooked) return;
    widget._dynEnabledHooked = true;
    const origCallback = widget.callback;
    widget.callback = function (value, ...rest) {
        let r;
        if (origCallback) {
            r = origCallback.call(this || widget, value, ...rest);
        }
        if (!node._dynBatchToggling) {
            syncToggleAllState(node);
            node.setDirtyCanvas?.(true, true);
            app.canvas?.setDirty(true, true);
        }
        return r;
    };
}

function hookToggleAllWidget(toggleWidget, node) {
    if (!toggleWidget) return;
    toggleWidget.label = "toggle_all";
    if (toggleWidget._dynToggleAllHooked) return;
    toggleWidget._dynToggleAllHooked = true;

    const origCallback = toggleWidget.callback;
    toggleWidget.callback = function (val, ...rest) {
        let r;
        if (origCallback) {
            r = origCallback.call(this || toggleWidget, val, ...rest);
        }
        if (!node._dynSyncingToggleAll) {
            setAllVisibleSlotsEnabled(node, Boolean(val));
        }
        return r;
    };

    const origSerialize = toggleWidget.serializeValue;
    toggleWidget.serializeValue = function () {
        syncToggleAllState(node);
        return origSerialize ? origSerialize.apply(this || toggleWidget, arguments) : Boolean(toggleWidget.value);
    };
}

function ensureToggleAllWidget(node) {
    if (!node || !node.widgets) return null;
    let toggleWidget = node.widgets.find((w) => w && w.name === "toggle_all");
    if (!toggleWidget && typeof node.addWidget === "function") {
        toggleWidget = node.addWidget(
            "toggle",
            "toggle_all",
            true,
            null,
            { on: "on", off: "off", serialize: false }
        );
        if (toggleWidget) {
            toggleWidget._dynFallbackToggle = true;
            toggleWidget.serialize = false;
            if (toggleWidget.options) {
                toggleWidget.options.serialize = false;
            }
        }
    }
    if (!toggleWidget) return null;

    hookToggleAllWidget(toggleWidget, node);

    const currentIdx = node.widgets.indexOf(toggleWidget);
    const countIdx = node.widgets.findIndex((w) => w && w.name === "lora_count");
    const shouldMove = countIdx !== -1 ? currentIdx !== countIdx - 1 : currentIdx !== 0;
    if (currentIdx !== -1 && shouldMove) {
        node.widgets.splice(currentIdx, 1);
        const beforeIdx = node.widgets.findIndex((w) => w && w.name === "lora_count");
        if (beforeIdx !== -1) {
            node.widgets.splice(beforeIdx, 0, toggleWidget);
        } else {
            const firstSlotIdx = node.widgets.findIndex((w) => w && w.name === "enabled_01");
            node.widgets.splice(firstSlotIdx !== -1 ? firstSlotIdx : 0, 0, toggleWidget);
        }
    }
    return toggleWidget;
}

function syncSlots(node, mode) {
    if (!node.widgets) return;
    ensureToggleAllWidget(node);
    const count = getVisibleSlotCount(node);
    let visibilityChanged = false;

    for (let i = 1; i <= MAX_LORAS; i++) {
        const visible = i <= count;
        const n = pad(i);
        const enabled = node.widgets.find((w) => w.name === `enabled_${n}`);
        const lora = node.widgets.find((w) => w.name === `lora_${n}`);
        if (enabled) {
            enabled.label = `enabled_${n}`;
            hookEnabledWidget(enabled, node);
        }
        if (lora) {
            lora.label = `lora_${n}`;
            hookLoraWidget(lora, node);
        }
        if (setWidgetVisible(enabled, visible)) visibilityChanged = true;
        if (setWidgetVisible(lora, visible)) visibilityChanged = true;

        if (mode === "single") {
            const strength = node.widgets.find((w) => w.name === `strength_${n}`);
            if (strength) {
                strength.label = `strength_${n}`;
                hookStrengthWidget(strength, node);
            }
            if (setWidgetVisible(strength, visible)) visibilityChanged = true;
        } else {
            const strengthModel = node.widgets.find((w) => w.name === `strength_model_${n}`);
            const strengthClip = node.widgets.find((w) => w.name === `strength_clip_${n}`);
            if (strengthModel) {
                strengthModel.label = `strength_model_${n}`;
                hookStrengthWidget(strengthModel, node);
            }
            if (strengthClip) {
                strengthClip.label = `strength_clip_${n}`;
                hookStrengthWidget(strengthClip, node);
            }
            if (setWidgetVisible(strengthModel, visible)) visibilityChanged = true;
            if (setWidgetVisible(strengthClip, visible)) visibilityChanged = true;
        }
    }

    syncToggleAllState(node);
    const size = node.computeSize();
    node.setSize([Math.max(node.size?.[0] || 0, MIN_WIDTH, size[0]), size[1]]);
    node.onResize?.(node.size);
    if (visibilityChanged) {
        node.setDirtyCanvas?.(true, true);
        node.graph?.setDirtyCanvas?.(true, true);
    }
    app.canvas?.setDirty(true, true);
}

function validateStrengthPrecision(valStr) {
    const clean = valStr.trim().replace(/^[+-]/, "");
    if (clean.includes(".")) {
        const decimals = clean.split(".")[1];
        if (decimals.length > 2) return false;
    }
    const val = parseFloat(valStr);
    if (Number.isNaN(val) || val < -100.0 || val > 100.0) return false;
    return true;
}

function parsePresetText(presetStr, mode) {
    if (!presetStr || typeof presetStr !== "string" || presetStr.length > MAX_PRESET_CHARS) return null;
    const raw = presetStr.replace(/\ufeff/g, "").trim();
    if (!raw || raw.toLowerCase() === "(no loras applied)") return null;

    const lines = raw.split(/\r\n|\r|\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return null;

    const headerMatch = lines[0].match(/^(\d+)\s+loaded:\s*$/i);
    if (!headerMatch) return null;

    const declaredCount = parseInt(headerMatch[1], 10);
    if (Number.isNaN(declaredCount) || declaredCount < 1 || declaredCount > MAX_CHAINED_LORAS) return null;

    const loraLines = lines.slice(1);
    if (!loraLines.length || loraLines.length !== declaredCount) return null;
    const slots = [];
    for (let i = 0; i < loraLines.length && i < MAX_LORAS; i++) {
        const parts = loraLines[i].split(",").map((p) => p.trim());
        if (parts.length < 2 || parts.length > 3 || parts.some((p) => !p)) return null;

        const name = parts[0];
        if (
            !name ||
            name.length > 1024 ||
            name.includes("..") ||
            name.startsWith("/") ||
            name.startsWith("\\") ||
            name.startsWith(".") ||
            name.startsWith("~") ||
            name.includes(":") ||
            /[;&|`$<>"*?]/.test(name) ||
            /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(name)
        ) {
            return null;
        }
        let strength = 1.0;
        let strengthModel = 1.0;
        let strengthClip = 1.0;

        if (parts.length === 2) {
            const m = parts[1].match(/^strength\s*=\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))$/);
            if (!m || !validateStrengthPrecision(m[1])) return null;
            strength = roundStrength(m[1]);
            strengthModel = strength;
            strengthClip = strength;
        } else if (parts.length === 3) {
            const m1 = parts[1].match(/^(model|clip)\s*=\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))$/);
            const m2 = parts[2].match(/^(model|clip)\s*=\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))$/);
            if (!m1 || !m2 || m1[1] === m2[1]) return null;
            if (!validateStrengthPrecision(m1[2]) || !validateStrengthPrecision(m2[2])) return null;
            const val1 = roundStrength(m1[2]);
            const val2 = roundStrength(m2[2]);
            if (m1[1] === "model") strengthModel = val1;
            if (m1[1] === "clip") strengthClip = val1;
            if (m2[1] === "model") strengthModel = val2;
            if (m2[1] === "clip") strengthClip = val2;
            strength = strengthModel;
        }

        slots.push({
            index: i + 1,
            enabled: true,
            lora: name,
            strength: Number.isFinite(strength) ? strength : 1.0,
            strength_model: Number.isFinite(strengthModel) ? strengthModel : 1.0,
            strength_clip: Number.isFinite(strengthClip) ? strengthClip : 1.0,
        });
    }
    return slots;
}

function resolveCanonicalLoraName(optionsValues, targetName) {
    if (!targetName || targetName === "None") return null;
    if (!Array.isArray(optionsValues) || optionsValues.length === 0) return targetName;
    const targetSlash = String(targetName).replace(/\\/g, "/");
    for (const v of optionsValues) {
        if (!v || v === "None") continue;
        if (v === targetName || String(v).replace(/\\/g, "/") === targetSlash) {
            return v;
        }
    }
    const targetLower = targetSlash.toLowerCase();
    for (const v of optionsValues) {
        if (!v || v === "None") continue;
        if (String(v).replace(/\\/g, "/").toLowerCase() === targetLower) {
            return v;
        }
    }
    return null;
}

function filterApplicablePresetSlots(node, mode, slots) {
    if (!Array.isArray(slots)) return [];
    const firstLoraWidget = node?.widgets?.find((w) => w && w.name === "lora_01");
    const optionsValues = firstLoraWidget?.options?.values;
    const applicable = [];
    for (const slot of slots) {
        if (!slot || !slot.lora || slot.lora === "None") continue;
        const canonical = resolveCanonicalLoraName(optionsValues, slot.lora);
        if (!canonical || canonical === "None") continue;

        if (mode === "single") {
            const s = roundStrength(slot.strength !== undefined ? slot.strength : 1.0);
            if (!Number.isFinite(s) || s === 0) continue;
            applicable.push({
                index: applicable.length + 1,
                enabled: slot.enabled !== undefined ? Boolean(slot.enabled) : true,
                lora: canonical,
                strength: s,
                strength_model: s,
                strength_clip: s,
            });
        } else {
            const sm = roundStrength(slot.strength_model !== undefined ? slot.strength_model : 1.0);
            const sc = roundStrength(slot.strength_clip !== undefined ? slot.strength_clip : 1.0);
            if ((!Number.isFinite(sm) || sm === 0) && (!Number.isFinite(sc) || sc === 0)) continue;
            applicable.push({
                index: applicable.length + 1,
                enabled: slot.enabled !== undefined ? Boolean(slot.enabled) : true,
                lora: canonical,
                strength: sm,
                strength_model: sm,
                strength_clip: sc,
            });
        }
        if (applicable.length >= MAX_LORAS) break;
    }
    return applicable;
}

function setWidgetValueAndNotify(node, widget, nextVal) {
    if (!widget || widget.value === nextVal) return;
    const oldVal = widget.value;
    widget.value = nextVal;
    if (typeof widget.callback === "function") {
        widget.callback.call(widget, nextVal);
    }
    notifyNodeWidgetChanged(node, widget, oldVal);
}

function applySlotsToNode(node, mode, slots, fromBackend = false) {
    if (!node || !node.widgets || !Array.isArray(slots)) return;
    if (slots.length < 1) {
        setAllVisibleSlotsEnabled(node, false);
        return;
    }

    const targetCount = Math.max(1, Math.min(MAX_LORAS, slots.length));

    node._dynBatchToggling = true;
    try {
        for (let i = 0; i < slots.length && i < MAX_LORAS; i++) {
            const slot = slots[i];
            const n = pad(slot.index || i + 1);
            const enabledWidget = node.widgets.find((w) => w.name === `enabled_${n}`);
            const loraWidget = node.widgets.find((w) => w.name === `lora_${n}`);

            if (enabledWidget) {
                const nextEnabled = slot.enabled !== undefined ? Boolean(slot.enabled) : true;
                if (Boolean(enabledWidget.value) !== nextEnabled) {
                    const oldVal = enabledWidget.value;
                    enabledWidget.value = nextEnabled;
                    if (typeof enabledWidget.callback === "function") {
                        enabledWidget.callback.call(enabledWidget, nextEnabled);
                    }
                    notifyNodeWidgetChanged(node, enabledWidget, oldVal);
                }
            }

            if (loraWidget) {
                let resolved = resolveCanonicalLoraName(loraWidget.options?.values, slot.lora);
                if (!resolved && fromBackend && slot.lora && slot.lora !== "None") {
                    // Backend already verified this hot-added LoRA exists in models/loras; keep dropdown in sync
                    if (Array.isArray(loraWidget.options?.values) && !loraWidget.options.values.includes(slot.lora)) {
                        loraWidget.options.values.push(slot.lora);
                    }
                    resolved = slot.lora;
                }
                setWidgetValueAndNotify(node, loraWidget, resolved || "None");
            }

            if (mode === "single") {
                const strengthWidget = node.widgets.find((w) => w.name === `strength_${n}`);
                if (strengthWidget) {
                    const nextStrength = roundStrength(slot.strength !== undefined ? slot.strength : 1.0);
                    setWidgetValueAndNotify(node, strengthWidget, nextStrength);
                }
            } else {
                const strengthModelWidget = node.widgets.find((w) => w.name === `strength_model_${n}`);
                const strengthClipWidget = node.widgets.find((w) => w.name === `strength_clip_${n}`);
                if (strengthModelWidget) {
                    const nextSm = roundStrength(slot.strength_model !== undefined ? slot.strength_model : 1.0);
                    setWidgetValueAndNotify(node, strengthModelWidget, nextSm);
                }
                if (strengthClipWidget) {
                    const nextSc = roundStrength(slot.strength_clip !== undefined ? slot.strength_clip : 1.0);
                    setWidgetValueAndNotify(node, strengthClipWidget, nextSc);
                }
            }
        }
    } finally {
        node._dynBatchToggling = false;
    }

    const countWidget = node.widgets.find((w) => w.name === "lora_count");
    if (countWidget && countWidget.value !== targetCount) {
        const oldCount = countWidget.value;
        countWidget.value = targetCount;
        if (typeof countWidget.callback === "function") {
            countWidget.callback.call(countWidget, targetCount);
        }
        notifyNodeWidgetChanged(node, countWidget, oldCount);
    }

    syncSlots(node, mode);
    node.setDirtyCanvas(true, true);
    app.canvas?.setDirty(true, true);
}

function normalizePresetSyncText(text) {
    if (typeof text !== "string") return "";
    return text.replace(/\ufeff/g, "").replace(/\r\n?/g, "\n").trim();
}

function resolveConfigLorasSource(node) {
    if (!node || !Array.isArray(node.inputs)) {
        return { active: false, isStatic: false, staticText: null, rawText: null, originNode: null };
    }
    const input = node.inputs.find((i) => i && (i.name === "config_loras" || i.name === "load_loras"));
    if (!input || input.link == null) {
        return { active: false, isStatic: false, staticText: null, rawText: null, originNode: null };
    }

    const graph = node.graph || app.graph;
    const resolveLinkOrigin = (linkId) => {
        const link = graph?.links?.[linkId];
        if (!link) return null;
        return (
            graph?.getNodeById?.(link.origin_id) ||
            graph?._nodes?.find((n) => n && String(n.id) === String(link.origin_id)) ||
            null
        );
    };

    let originNode = resolveLinkOrigin(input.link);
    const visited = new Set([node]);
    let steps = 0;

    while (originNode && steps < 64) {
        steps++;
        if (visited.has(originNode)) {
            return { active: false, isStatic: false, staticText: null, rawText: null, originNode: null };
        }
        visited.add(originNode);

        // Mode 2 = Muted (Never): ComfyUI drops link -> backend receives config_loras=None
        if (originNode.mode === 2) {
            return { active: false, isStatic: false, staticText: null, rawText: null, originNode: null };
        }

        // Mode 4 = Bypassed: follow matching connected STRING pass-through input, else link is dropped
        if (originNode.mode === 4) {
            const passInput = Array.isArray(originNode.inputs)
                ? originNode.inputs.find(
                    (inp) =>
                        inp &&
                        inp.link != null &&
                        (!inp.type || inp.type === "STRING" || inp.type === "*" || String(inp.type).toUpperCase().includes("STRING"))
                )
                : null;
            if (!passInput) {
                return { active: false, isStatic: false, staticText: null, rawText: null, originNode: null };
            }
            originNode = resolveLinkOrigin(passInput.link);
            continue;
        }
        break;
    }

    if (!originNode || steps >= 64) {
        return { active: false, isStatic: false, staticText: null, rawText: null, originNode: null };
    }

    // Upstream stack nodes produce loaded_loras dynamically at backend runtime
    if (NODES[originNode.comfyClass || originNode.type]) {
        return { active: true, isStatic: false, staticText: null, rawText: null, originNode };
    }

    // Nodes with connected inputs transform upstream data dynamically at backend runtime
    const hasConnectedInputs =
        Array.isArray(originNode.inputs) && originNode.inputs.some((inp) => inp && inp.link != null);
    if (hasConnectedInputs) {
        return { active: true, isStatic: false, staticText: null, rawText: null, originNode };
    }

    // Pure static string node: exactly 1 active/serialized string widget (no extra selector/transform widgets)
    const activeWidgets = Array.isArray(originNode.widgets)
        ? originNode.widgets.filter((w) => w && !w.hidden && w.type !== "hidden" && w.serialize !== false)
        : [];
    if (activeWidgets.length === 1 && typeof activeWidgets[0].value === "string") {
        const rawText = activeWidgets[0].value;
        const cleanedText = normalizePresetSyncText(rawText);
        return {
            active: cleanedText.length > 0,
            isStatic: true,
            staticText: cleanedText,
            rawText,
            originNode,
        };
    }

    // Multi-widget / dynamic nodes (e.g. String Switch, String Replace, String Concatenate): do not guess pre-run
    return { active: true, isStatic: false, staticText: null, rawText: null, originNode };
}

function trySyncFromConnectedPreset(node, mode) {
    if (!node || !node.inputs || node._dynSyncingPreset) return;
    node._dynSyncingPreset = true;
    try {
        const source = resolveConfigLorasSource(node);
        if (!source.isStatic || !source.originNode) {
            if (!source.active) {
                node._lastAppliedPresetText = null;
            }
            return;
        }

        const originNode = source.originNode;
        if (originNode.widgets) {
            if (!originNode._dynStackTargets) {
                originNode._dynStackTargets = new Map();
                const notifyTargets = () => {
                    for (const [targetNode, targetMode] of originNode._dynStackTargets.entries()) {
                        trySyncFromConnectedPreset(targetNode, targetMode);
                    }
                };
                for (const w of originNode.widgets) {
                    const origCb = w.callback;
                    w.callback = function () {
                        const res = origCb?.apply(this, arguments);
                        notifyTargets();
                        return res;
                    };
                    if (w.inputEl && typeof w.inputEl.addEventListener === "function" && !w.inputEl._dynInputHooked) {
                        w.inputEl._dynInputHooked = true;
                        w.inputEl.addEventListener("input", () => {
                            notifyTargets();
                        });
                    }
                }
                const origOriginWidgetChanged = originNode.onWidgetChanged;
                originNode.onWidgetChanged = function () {
                    const res = origOriginWidgetChanged?.apply(this, arguments);
                    notifyTargets();
                    return res;
                };
            }
            originNode._dynStackTargets.set(node, mode);
        }

        // If input is empty, blank, or whitespace, treat as not connected (keep existing manual slots & toggle_all)
        if (!source.staticText) {
            node._lastAppliedPresetText = null;
            return;
        }

        if (source.staticText !== node._lastAppliedPresetText) {
            node._lastAppliedPresetText = source.staticText;
            const slots = parsePresetText(source.rawText, mode);
            // Minimum config_loras is 1 LoRA
            if (slots && slots.length >= 1) {
                const applicable = filterApplicablePresetSlots(node, mode, slots);
                applySlotsToNode(node, mode, applicable);
            }
        }
    } finally {
        node._dynSyncingPreset = false;
    }
}

function hookCount(node, mode) {
    const countWidget = node.widgets?.find((w) => w.name === "lora_count");
    if (!countWidget) return;
    if (countWidget.options) {
        countWidget.options.round = 1;
        countWidget.options.precision = 0;
        countWidget.options.min = 1;
        countWidget.options.max = MAX_LORAS;
    }
    const initCleanCount = normalizeCount(countWidget.value);
    if (countWidget.value !== initCleanCount) {
        const prevCount = countWidget.value;
        countWidget.value = initCleanCount;
        notifyNodeWidgetChanged(node, countWidget, prevCount);
    }
    if (countWidget._dynHooked) return;
    countWidget._dynHooked = true;

    const orig = countWidget.callback;
    countWidget.callback = function (val, ...rest) {
        const rawInput = val !== undefined ? val : countWidget.value;
        const cleanCount = normalizeCount(rawInput);
        countWidget.value = cleanCount;
        if (rawInput !== cleanCount) {
            Promise.resolve().then(() => {
                const currentCount = normalizeCount(countWidget.value);
                if (countWidget.value !== currentCount) {
                    countWidget.value = currentCount;
                }
                notifyNodeWidgetChanged(node, countWidget, rawInput);
            });
        }
        const r = orig?.call(this || countWidget, cleanCount, ...rest);
        syncSlots(node, mode);
        return r;
    };

    const origSerialize = countWidget.serializeValue;
    countWidget.serializeValue = function () {
        const raw = origSerialize ? origSerialize.apply(this || countWidget, arguments) : countWidget.value;
        const cleanCount = normalizeCount(raw);
        countWidget.value = cleanCount;
        return cleanCount;
    };
}

function hookNodeConfigure(node, mode) {
    if (!node || node._dynConfigureHooked || typeof node.configure !== "function") return;
    node._dynConfigureHooked = true;
    const origConfigure = node.configure;
    const legacyLen = mode === "single" ? 1 + MAX_LORAS * 3 : 1 + MAX_LORAS * 4;
    const currentLen = legacyLen + 1;

    node.configure = function (info) {
        let patchedInfo = info;
        let removedToggle = null;
        if (this.widgets && Array.isArray(info?.widgets_values)) {
            const toggleIdx = this.widgets.findIndex((w) => w && w.name === "toggle_all");
            const toggleWidget = toggleIdx !== -1 ? this.widgets[toggleIdx] : null;
            if (toggleWidget && toggleWidget._dynFallbackToggle) {
                if (info.widgets_values.length < this.widgets.length) {
                    removedToggle = this.widgets.splice(toggleIdx, 1)[0];
                }
            } else if (
                toggleWidget &&
                info.widgets_values.length === legacyLen &&
                typeof info.widgets_values[2] === "string"
            ) {
                // Legacy workflow saved before toggle_all existed: [lora_count, enabled_01, lora_01, ...]
                patchedInfo = {
                    ...info,
                    widgets_values: [true, ...info.widgets_values],
                };
            } else if (
                toggleWidget &&
                info.widgets_values.length === currentLen &&
                typeof info.widgets_values[0] === "number" &&
                typeof info.widgets_values[1] === "boolean" &&
                typeof info.widgets_values[3] === "string"
            ) {
                // Workflow saved when toggle_all was below lora_count: [lora_count, toggle_all, enabled_01, lora_01, ...]
                patchedInfo = {
                    ...info,
                    widgets_values: [
                        info.widgets_values[1],
                        info.widgets_values[0],
                        ...info.widgets_values.slice(2),
                    ],
                };
            }
        }
        try {
            return origConfigure.call(this, patchedInfo);
        } finally {
            if (removedToggle && this.widgets && !this.widgets.includes(removedToggle)) {
                this.widgets.push(removedToggle);
            }
            ensureToggleAllWidget(this);
            hookCount(this, mode);
            syncSlots(this, mode);
            if (patchedInfo !== info && this.widgets) {
                for (const w of this.widgets) {
                    if (w && !w.hidden && w.type !== "hidden") {
                        notifyNodeWidgetChanged(this, w, w.value);
                    }
                }
            }
        }
    };
}

function installHooks(nodeType, mode) {
    const onMouseDown = nodeType.prototype.onMouseDown;
    nodeType.prototype.onMouseDown = function (event, pos, canvas) {
        try {
            if (this.widgets && pos) {
                for (const w of this.widgets) {
                    if (!isLoraSlotWidget(w) || w.hidden) continue;
                    if (w.last_y != null) {
                        const h = w.computeSize ? w.computeSize()[1] : (typeof LiteGraph !== "undefined" ? LiteGraph.NODE_WIDGET_HEIGHT : 20);
                        if (pos[1] >= w.last_y && pos[1] <= w.last_y + (h || 20)) {
                            trackLoraWidgetClick(w, this);
                            break;
                        }
                    }
                }
            }
        } catch (e) {}
        if (onMouseDown) {
            return onMouseDown.apply(this, arguments);
        }
    };

    const origOnWidgetChanged = nodeType.prototype.onWidgetChanged;
    nodeType.prototype.onWidgetChanged = function (name, value, oldValue, widget) {
        const w = widget || this.widgets?.find((x) => x && x.name === name);
        if (!w || !w._dynNotifyingChange) {
            if (name && name.startsWith("strength_")) {
                const rounded = roundStrength(value);
                if (typeof rounded === "number" && Number.isFinite(rounded)) {
                    if (w && w.value !== rounded) w.value = rounded;
                    if (value !== rounded) {
                        const rawVal = value;
                        value = rounded;
                        Promise.resolve().then(() => {
                            if (w) {
                                const currentRounded = roundStrength(w.value);
                                if (typeof currentRounded === "number" && Number.isFinite(currentRounded)) {
                                    if (w.value !== currentRounded) w.value = currentRounded;
                                    notifyNodeWidgetChanged(this, w, rawVal);
                                }
                            }
                        });
                    }
                }
            } else if (name === "lora_count") {
                const cleanCount = normalizeCount(value);
                if (w && w.value !== cleanCount) w.value = cleanCount;
                if (value !== cleanCount) {
                    const rawVal = value;
                    value = cleanCount;
                    Promise.resolve().then(() => {
                        if (w) {
                            const currentCount = normalizeCount(w.value);
                            if (w.value !== currentCount) w.value = currentCount;
                            notifyNodeWidgetChanged(this, w, rawVal);
                        }
                    });
                }
                syncSlots(this, mode);
            } else if (name === "toggle_all" && !this._dynSyncingToggleAll) {
                setAllVisibleSlotsEnabled(this, Boolean(value));
            } else if (name && name.startsWith("enabled_") && !this._dynBatchToggling) {
                syncToggleAllState(this);
            }
        }
        if (origOnWidgetChanged) {
            return origOnWidgetChanged.call(this, name, value, oldValue, widget);
        }
    };

    const onNodeCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
        const r = onNodeCreated?.apply(this, arguments);
        hookNodeConfigure(this, mode);
        hookCount(this, mode);
        syncSlots(this, mode);
        return r;
    };

    const onConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
        const r = onConfigure?.apply(this, arguments);
        hookCount(this, mode);
        syncSlots(this, mode);
        setTimeout(() => {
            trySyncFromConnectedPreset(this, mode);
        }, 100);
        return r;
    };

    const onConnectionsChange = nodeType.prototype.onConnectionsChange;
    nodeType.prototype.onConnectionsChange = function (type, index, isConnected, link_info, input_info) {
        const r = onConnectionsChange?.apply(this, arguments);
        if (type === 1) {
            if (isConnected) {
                setTimeout(() => {
                    trySyncFromConnectedPreset(this, mode);
                }, 50);
            } else {
                const inputName = input_info?.name || this.inputs?.[index]?.name;
                if (!inputName || inputName === "config_loras" || inputName === "load_loras") {
                    this._lastAppliedPresetText = null;
                }
            }
        }
        return r;
    };

    const getExtraMenuOptions = nodeType.prototype.getExtraMenuOptions;
    nodeType.prototype.getExtraMenuOptions = function (_, options) {
        const r = getExtraMenuOptions?.apply(this, arguments);
        options.push(
            {
                content: "Apply Preset from Clipboard",
                callback: async () => {
                    try {
                        const text = await navigator.clipboard.readText();
                        const slots = parsePresetText(text, mode);
                        if (slots && slots.length >= 1) {
                            applySlotsToNode(this, mode, filterApplicablePresetSlots(this, mode, slots));
                        } else {
                            alert("Clipboard does not contain a valid LoRA preset (minimum 1 LoRA required, e.g. '1 loaded:\\n...').");
                        }
                    } catch (e) {
                        alert("Could not read clipboard: " + e.message);
                    }
                },
            },
            {
                content: "Apply Preset from Text...",
                callback: () => {
                    const text = prompt("Paste LoRA preset text:");
                    if (!text || !text.trim()) return;
                    const slots = parsePresetText(text, mode);
                    if (slots && slots.length >= 1) {
                        applySlotsToNode(this, mode, filterApplicablePresetSlots(this, mode, slots));
                    } else {
                        alert("Invalid LoRA preset format. Minimum 1 LoRA required (expected '<N> loaded:\\n...' with N >= 1).");
                    }
                },
            }
        );
        return r;
    };

    const onSerialize = nodeType.prototype.onSerialize;
    nodeType.prototype.onSerialize = function (data) {
        const r = onSerialize?.apply(this, arguments);
        if (this.widgets) {
            if (Array.isArray(data?.widgets_values) && data.widgets_values.length === this.widgets.length) {
                for (let i = this.widgets.length - 1; i >= 0; i--) {
                    const w = this.widgets[i];
                    if (w && w.serialize === false) {
                        data.widgets_values.splice(i, 1);
                    }
                }
            }
            let serializedIdx = 0;
            for (const w of this.widgets) {
                if (!w) {
                    serializedIdx++;
                    continue;
                }
                if (w.serialize === false) continue;
                if (w.name && w.name.startsWith("strength_")) {
                    const roundedVal = roundStrength(w.value);
                    if (typeof roundedVal === "number" && Number.isFinite(roundedVal)) {
                        w.value = roundedVal;
                    }
                    if (Array.isArray(data?.widgets_values) && (typeof data.widgets_values[serializedIdx] === "number" || typeof data.widgets_values[serializedIdx] === "string")) {
                        const serRounded = roundStrength(data.widgets_values[serializedIdx]);
                        if (typeof serRounded === "number" && Number.isFinite(serRounded)) {
                            data.widgets_values[serializedIdx] = serRounded;
                        }
                    }
                } else if (w.name === "lora_count") {
                    const cleanCount = normalizeCount(w.value);
                    w.value = cleanCount;
                    if (Array.isArray(data?.widgets_values) && data.widgets_values[serializedIdx] !== undefined) {
                        data.widgets_values[serializedIdx] = normalizeCount(data.widgets_values[serializedIdx]);
                    }
                }
                serializedIdx++;
            }
        }
        return r;
    };

    const onDrawForeground = nodeType.prototype.onDrawForeground;
    nodeType.prototype.onDrawForeground = function () {
        const r = onDrawForeground?.apply(this, arguments);
        const countWidget = this.widgets?.find((w) => w.name === "lora_count");
        if (countWidget) {
            const count = normalizeCount(countWidget.value);
            if (count !== this._dynLastCount) {
                this._dynLastCount = count;
                syncSlots(this, mode);
            }
        }
        return r;
    };
}

app.registerExtension({
    name: "dynamic.lora.loader.stack",

    setup() {
        try {
            injectHighlightStyles();
            installContextMenuFocusHook();
            hookCanvasProcessNodeWidgets();
            setupCanvasClickListener();
        } catch (e) {}
    },

    async beforeRegisterNodeDef(nodeType, nodeData) {
        const mode = NODES[nodeData.name];
        if (!mode) return;
        installHooks(nodeType, mode);
    },

    nodeCreated(node) {
        const mode = NODES[node.comfyClass];
        if (!mode) return;
        try {
            injectHighlightStyles();
            installContextMenuFocusHook();
            hookCanvasProcessNodeWidgets();
            setupCanvasClickListener();
        } catch (e) {}
        hookNodeConfigure(node, mode);
        hookCount(node, mode);
        syncSlots(node, mode);
    },
});

function findNodeByUniqueId(uniqueId) {
    if (!uniqueId || !app.graph) return null;
    const idStr = String(uniqueId);
    const searchGraph = (graph, targetId) => {
        if (!graph) return null;
        const direct = graph.getNodeById?.(targetId) || graph._nodes?.find((n) => String(n.id) === targetId);
        if (direct) return direct;
        return null;
    };

    // ComfyUI UI 2.0 Subgraph unique_id format: "parentId:childId:..."
    if (idStr.includes(":")) {
        const parts = idStr.split(":");
        let currentGraph = app.graph;
        let currentNode = null;
        for (let i = 0; i < parts.length; i++) {
            currentNode = searchGraph(currentGraph, parts[i]);
            if (!currentNode) break;
            if (i < parts.length - 1) {
                currentGraph = currentNode.subgraph || currentNode.innerGraph || null;
                if (!currentGraph) {
                    currentNode = null;
                    break;
                }
            }
        }
        if (currentNode) return currentNode;
    }

    // Standard top-level lookup
    const topNode = searchGraph(app.graph, idStr);
    if (topNode) return topNode;

    // Recursive fallback inside any loaded Subgraphs
    const walkSubgraphs = (graph, visited = new Set()) => {
        if (!graph || visited.has(graph)) return null;
        visited.add(graph);
        const nodes = graph._nodes || [];
        for (const n of nodes) {
            if (!n) continue;
            if (String(n.id) === idStr) return n;
            const sub = n.subgraph || n.innerGraph;
            if (sub) {
                const found = walkSubgraphs(sub, visited);
                if (found) return found;
            }
        }
        return null;
    };
    return walkSubgraphs(app.graph);
}

function shouldApplyBackendSync(node, data) {
    if (!node || !NODES[node.comfyClass || node.type]) return false;
    const source = resolveConfigLorasSource(node);
    if (!source.active) return false;
    if (source.isStatic && typeof data?.preset_text === "string") {
        if (normalizePresetSyncText(data.preset_text) !== source.staticText) {
            return false;
        }
    }
    return true;
}

api.addEventListener("dynamic_lora_sync_ui", (event) => {
    const data = event.detail;
    if (!data || !data.node_id || !Array.isArray(data.slots)) return;
    const node = findNodeByUniqueId(data.node_id);
    if (!shouldApplyBackendSync(node, data)) return;
    if (data.slots.length < 1) {
        setAllVisibleSlotsEnabled(node, false);
        return;
    }
    applySlotsToNode(node, data.mode, data.slots, true);
});
