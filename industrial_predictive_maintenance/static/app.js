(() => {
    "use strict";

    const $ = (sel, root = document) => root.querySelector(sel);
    const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

    const PAGE_META = {
        dashboard: { title: "Dashboard", eyebrow: "INDUSTRIAL OPERATIONS / OVERVIEW" },
        machines: { title: "Machines", eyebrow: "INDUSTRIAL OPERATIONS / ASSETS" },
        prediction: { title: "Failure prediction", eyebrow: "INDUSTRIAL OPERATIONS / AI ASSESSMENT" },
        alerts: { title: "Alerts", eyebrow: "INDUSTRIAL OPERATIONS / WARNING CENTRE" },
        "damage-map": { title: "Damage map", eyebrow: "INDUSTRIAL OPERATIONS / FAULT LOCALIZATION" },
        maintenance: { title: "Maintenance logs", eyebrow: "INDUSTRIAL OPERATIONS / SERVICE HISTORY" },
        "model-info": { title: "Model insights", eyebrow: "INDUSTRIAL OPERATIONS / AI TRANSPARENCY" },
    };

    const PRESETS = {
        normal: { temperature: 62, vibration: 2.2, pressure: 5.2, rpm: 1500, operating_hours: 2400 },
        warning: { temperature: 79, vibration: 4.8, pressure: 4.6, rpm: 1580, operating_hours: 6800 },
        critical: { temperature: 108, vibration: 10.8, pressure: 2.4, rpm: 2220, operating_hours: 11200 },
    };

    const RISK_COLORS = {
        High: "#dc4545",
        Medium: "#e89a14",
        Low: "#1ea36e",
    };

    const RISK_GUIDANCE = {
        High: "Immediate inspection recommended. Elevated failure probability detected — review alerts and consider scheduling corrective maintenance.",
        Medium: "Monitor operating parameters closely and plan a preventive inspection during the next maintenance window.",
        Low: "Machine is operating within healthy parameters. Continue routine monitoring and scheduled servicing.",
    };

    const state = {
        currentPage: "dashboard",
        summary: { machines: 0, open_alerts: 0, high_risk: 0, latest: [] },
        machines: [],
        alerts: [],
        maintenance: [],
        dashRiskFilter: "All",
        dashSearch: "",
        machinesSearch: "",
        machinesStatus: "All",
        alertsStatus: "All",
        alertsRisk: "All",
        alertsSearch: "",
        maintMachine: "All",
        maintSearch: "",
        historyMachineId: null,
        damageData: null,
        selectedZoneId: null,
        modelInfo: null,
        charts: {},
        confirmResolver: null,
    };

    // ==================== UTILITIES ====================
    function escapeHtml(val) {
        return String(val ?? "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    function safeRiskLevel(level) {
        return level === "High" || level === "Medium" || level === "Low" ? level : "Low";
    }

    function safeStatus(status) {
        if (status === "Running" || status === "Maintenance" || status === "Open" || status === "Resolved") {
            return status;
        }
        return "muted";
    }

    function riskTag(level) {
        const lvl = safeRiskLevel(level);
        return `<span class="risk ${lvl}">${lvl} risk</span>`;
    }

    function statusTag(status) {
        const cls = safeStatus(status);
        return `<span class="status-pill ${cls}">${escapeHtml(status)}</span>`;
    }

    function formatDateTime(iso) {
        if (!iso) return "—";
        const d = new Date(iso);
        if (Number.isNaN(d.getTime())) return String(iso);
        return d.toLocaleString("en-IN", {
            day: "2-digit", month: "short", year: "numeric",
            hour: "2-digit", minute: "2-digit",
        });
    }

    function formatDate(dateStr) {
        if (!dateStr) return "—";
        const d = new Date(dateStr + (dateStr.length === 10 ? "T00:00:00" : ""));
        if (Number.isNaN(d.getTime())) return String(dateStr);
        return d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
    }

    function formatRelative(iso) {
        if (!iso) return "";
        const d = new Date(iso);
        if (Number.isNaN(d.getTime())) return "";
        const diffSec = Math.floor((Date.now() - d.getTime()) / 1000);
        if (diffSec < 60) return "Just now";
        const min = Math.floor(diffSec / 60);
        if (min < 60) return `${min}m ago`;
        const hr = Math.floor(min / 60);
        if (hr < 24) return `${hr}h ago`;
        const days = Math.floor(hr / 24);
        if (days < 30) return `${days}d ago`;
        return formatDate(iso);
    }

    function formatCurrency(val) {
        const num = Number(val) || 0;
        return "₹" + num.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }

    function todayIso() {
        const d = new Date();
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, "0");
        const day = String(d.getDate()).padStart(2, "0");
        return `${y}-${m}-${day}`;
    }

    function csvEscape(v) {
        const s = String(v ?? "");
        return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    }

    function exportCsv(filename, headers, rows) {
        if (!rows.length) {
            toast("No rows to export.", "warning");
            return;
        }
        const lines = [headers.map(csvEscape).join(",")];
        rows.forEach(row => lines.push(row.map(csvEscape).join(",")));
        const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        toast(`Exported ${rows.length} record${rows.length === 1 ? "" : "s"} to ${filename}.`, "success");
    }

    function setButtonLoading(btn, loading, busyText) {
        if (!btn) return;
        if (loading) {
            btn.dataset.origHtml = btn.innerHTML;
            btn.disabled = true;
            btn.innerHTML = `<span class="btn-spinner" aria-hidden="true"></span><span>${escapeHtml(busyText)}</span>`;
        } else {
            btn.disabled = false;
            if (btn.dataset.origHtml) {
                btn.innerHTML = btn.dataset.origHtml;
            }
        }
    }

    function setConnectionState(online, detail) {
        const dot = $("#status-dot");
        const label = $("#status-label");
        const sub = $("#status-detail");
        if (!dot || !label || !sub) return;
        dot.classList.toggle("offline", !online);
        label.textContent = online ? "Demo environment" : "Connection issue";
        sub.textContent = detail || (online ? "Local database connected" : "Unable to reach API");
    }

    function markSynced() {
        const el = $("#last-updated");
        if (el) {
            el.textContent = "Updated " + new Date().toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
        }
    }

    // ==================== TOASTS ====================
    function toast(message, type = "info", duration = 3200) {
        const container = $("#toast-container");
        if (!container) return;
        const el = document.createElement("div");
        el.className = `toast ${type}`;
        el.innerHTML = `
      <span class="toast-msg">${escapeHtml(message)}</span>
      <button type="button" class="toast-close" aria-label="Dismiss notification">&times;</button>
    `;
        const remove = () => {
            if (!el.parentNode) return;
            el.style.opacity = "0";
            el.style.transform = "translateY(8px)";
            el.style.transition = "opacity 0.18s ease, transform 0.18s ease";
            setTimeout(() => el.remove(), 190);
        };
        el.querySelector(".toast-close").addEventListener("click", remove);
        container.appendChild(el);
        setTimeout(remove, duration);
    }

    // ==================== API ====================
    async function api(url, opts = {}) {
        try {
            const res = await fetch(url, {
                headers: { "Content-Type": "application/json" },
                ...opts,
            });
            const text = await res.text();
            let data = {};
            try {
                data = text ? JSON.parse(text) : {};
            } catch {
                data = { error: `Unexpected server response (${res.status})` };
            }
            if (res.status === 401 && !url.startsWith("/api/auth/")) {
                window.location.href = "/login";
                throw new Error("Session expired. Redirecting to sign in…");
            }
            if (!res.ok) {
                throw new Error(data.error || `Request failed (${res.status})`);
            }
            setConnectionState(true);
            return data;
        } catch (err) {
            if (err instanceof TypeError) {
                setConnectionState(false, "API server unreachable");
            }
            throw err;
        }
    }

    // ==================== CHART HELPERS ====================
    function destroyChart(key) {
        if (state.charts[key]) {
            state.charts[key].destroy();
            delete state.charts[key];
        }
    }

    function hasChartJs() {
        return typeof window.Chart === "function";
    }

    function renderFallbackBars(el, items, unit = "%", emptyText = "No data available yet.") {
        if (!el) return;
        if (!items.length) {
            el.innerHTML = `<div class="empty-state compact"><p>${escapeHtml(emptyText)}</p></div>`;
            return;
        }
        const maxVal = Math.max(...items.map(i => i.value), unit === "%" ? 100 : 1);
        el.innerHTML = items.map(item => {
            const pct = Math.max(0, Math.min(100, (item.value / maxVal) * 100));
            const lvlClass = item.level ? safeRiskLevel(item.level) : "";
            const valText = unit === "₹"
                ? formatCurrency(item.value)
                : `${Number(item.value).toFixed(1)}${unit}`;
            return `
        <div class="fb-row">
          <span class="fb-label" title="${escapeHtml(item.label)}">${escapeHtml(item.label)}</span>
          <div class="fb-track"><div class="fb-fill ${lvlClass}" style="width:${pct}%"></div></div>
          <span class="fb-val">${escapeHtml(valText)}</span>
        </div>
      `;
        }).join("");
    }

    function renderRiskBarChart() {
        const canvas = $("#riskBarChart");
        const fallback = $("#risk-bar-fallback");
        const latest = [...state.summary.latest].sort((a, b) => b.risk_score - a.risk_score);

        if (!canvas || !fallback) return;

        if (!hasChartJs() || !latest.length) {
            destroyChart("riskBar");
            canvas.classList.add("hidden");
            fallback.classList.remove("hidden");
            renderFallbackBars(
                fallback,
                latest.map(x => ({ label: x.machine_name, value: x.risk_score, level: x.risk_level })),
                "%",
                "Run predictions to compare machine failure risks."
            );
            return;
        }

        canvas.classList.remove("hidden");
        fallback.classList.add("hidden");
        destroyChart("riskBar");

        state.charts.riskBar = new Chart(canvas, {
            type: "bar",
            data: {
                labels: latest.map(x => x.machine_name),
                datasets: [{
                    label: "Failure risk (%)",
                    data: latest.map(x => Number(x.risk_score)),
                    backgroundColor: latest.map(x => RISK_COLORS[safeRiskLevel(x.risk_level)]),
                    borderRadius: 7,
                    maxBarThickness: 44,
                }],
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: {
                    legend: { display: false },
                    tooltip: {
                        callbacks: {
                            label: ctx => `Risk score: ${ctx.parsed.y}% (${latest[ctx.dataIndex].risk_level})`,
                        },
                    },
                },
                scales: {
                    x: {
                        grid: { display: false },
                        ticks: { color: "#5f6e85", font: { size: 11 } },
                    },
                    y: {
                        min: 0,
                        max: 100,
                        grid: { color: "#eef2f7" },
                        ticks: { color: "#7b8aa1", font: { size: 11 }, callback: v => `${v}%` },
                    },
                },
            },
        });
    }

    function renderRiskDoughnutChart() {
        const canvas = $("#riskDoughnutChart");
        const fallback = $("#risk-doughnut-fallback");
        const center = $("#doughnut-center");
        const legend = $("#risk-dist-legend");
        const latest = state.summary.latest;

        const counts = { Low: 0, Medium: 0, High: 0 };
        latest.forEach(x => { counts[safeRiskLevel(x.risk_level)]++; });
        const total = latest.length;

        $("#doughnut-total").textContent = String(total);
        if (legend) {
            legend.innerHTML = [
                ["Low", counts.Low, "#1ea36e"],
                ["Medium", counts.Medium, "#e89a14"],
                ["High", counts.High, "#dc4545"],
            ].map(([name, cnt, col]) => `
        <span class="dist-legend-item">
          <i class="swatch" style="background:${col};margin-left:0"></i>
          <span>${name}: <b>${cnt}</b></span>
        </span>
      `).join("");
        }

        if (!canvas || !fallback) return;

        if (!hasChartJs() || total === 0) {
            destroyChart("riskDoughnut");
            canvas.classList.add("hidden");
            if (center) center.classList.add("hidden");
            fallback.classList.remove("hidden");
            renderFallbackBars(
                fallback,
                [
                    { label: "High risk", value: total ? (counts.High / total) * 100 : 0, level: "High" },
                    { label: "Medium risk", value: total ? (counts.Medium / total) * 100 : 0, level: "Medium" },
                    { label: "Low risk", value: total ? (counts.Low / total) * 100 : 0, level: "Low" },
                ],
                "%",
                "No assessments yet."
            );
            return;
        }

        canvas.classList.remove("hidden");
        if (center) center.classList.remove("hidden");
        fallback.classList.add("hidden");
        destroyChart("riskDoughnut");

        state.charts.riskDoughnut = new Chart(canvas, {
            type: "doughnut",
            data: {
                labels: ["Low risk", "Medium risk", "High risk"],
                datasets: [{
                    data: [counts.Low, counts.Medium, counts.High],
                    backgroundColor: [RISK_COLORS.Low, RISK_COLORS.Medium, RISK_COLORS.High],
                    borderWidth: 2,
                    borderColor: "#ffffff",
                    hoverOffset: 5,
                }],
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                cutout: "70%",
                plugins: {
                    legend: { display: false },
                    tooltip: {
                        callbacks: {
                            label: ctx => `${ctx.label}: ${ctx.parsed} machine${ctx.parsed === 1 ? "" : "s"}`,
                        },
                    },
                },
            },
        });
    }

    function renderLineTrendChart(chartKey, canvasId, fallbackId, rows, emptyText) {
        const canvas = $(canvasId);
        const fallback = $(fallbackId);
        if (!canvas || !fallback) return;

        const ordered = [...rows].reverse(); // oldest -> newest
        if (!hasChartJs() || !ordered.length) {
            destroyChart(chartKey);
            canvas.classList.add("hidden");
            fallback.classList.remove("hidden");
            renderFallbackBars(
                fallback,
                rows.slice(0, 6).map(r => ({
                    label: formatDateTime(r.predicted_at),
                    value: r.risk_score,
                    level: r.risk_level,
                })),
                "%",
                emptyText
            );
            return;
        }

        canvas.classList.remove("hidden");
        fallback.classList.add("hidden");
        destroyChart(chartKey);

        state.charts[chartKey] = new Chart(canvas, {
            type: "line",
            data: {
                labels: ordered.map(r => {
                    const d = new Date(r.predicted_at);
                    return Number.isNaN(d.getTime())
                        ? r.predicted_at
                        : d.toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
                }),
                datasets: [{
                    label: "Risk score (%)",
                    data: ordered.map(r => Number(r.risk_score)),
                    borderColor: "#315ee8",
                    backgroundColor: "rgba(49, 94, 232, 0.10)",
                    borderWidth: 2.5,
                    tension: 0.28,
                    fill: true,
                    pointRadius: 4,
                    pointHoverRadius: 6,
                    pointBackgroundColor: ordered.map(r => RISK_COLORS[safeRiskLevel(r.risk_level)]),
                    pointBorderColor: "#fff",
                    pointBorderWidth: 1.5,
                }],
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: {
                    legend: { display: false },
                    tooltip: {
                        callbacks: {
                            label: ctx => `Risk: ${ctx.parsed.y}% (${ordered[ctx.dataIndex].risk_level})`,
                        },
                    },
                },
                scales: {
                    x: {
                        grid: { display: false },
                        ticks: { color: "#6b7a90", font: { size: 10.5 }, maxRotation: 30, autoSkip: true },
                    },
                    y: {
                        min: 0,
                        max: 100,
                        grid: { color: "#eef2f7" },
                        ticks: { color: "#7b8aa1", font: { size: 11 }, callback: v => `${v}%` },
                    },
                },
            },
        });
    }

    function renderMaintCostChart() {
        const canvas = $("#maintCostChart");
        const fallback = $("#maint-chart-fallback");
        if (!canvas || !fallback) return;

        const totals = new Map();
        state.maintenance.forEach(item => {
            totals.set(item.machine_name, (totals.get(item.machine_name) || 0) + (Number(item.cost) || 0));
        });
        const entries = [...totals.entries()].sort((a, b) => b[1] - a[1]);

        if (!hasChartJs() || !entries.length) {
            destroyChart("maintCost");
            canvas.classList.add("hidden");
            fallback.classList.remove("hidden");
            renderFallbackBars(
                fallback,
                entries.map(([label, value]) => ({ label, value })),
                "₹",
                "Log maintenance records to visualize cost per machine."
            );
            return;
        }

        canvas.classList.remove("hidden");
        fallback.classList.add("hidden");
        destroyChart("maintCost");

        state.charts.maintCost = new Chart(canvas, {
            type: "bar",
            data: {
                labels: entries.map(([name]) => name),
                datasets: [{
                    label: "Total cost (₹)",
                    data: entries.map(([, val]) => Number(val.toFixed(2))),
                    backgroundColor: "#315ee8",
                    borderRadius: 7,
                    maxBarThickness: 42,
                }],
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: {
                    legend: { display: false },
                    tooltip: {
                        callbacks: { label: ctx => `Spend: ${formatCurrency(ctx.parsed.y)}` },
                    },
                },
                scales: {
                    x: {
                        grid: { display: false },
                        ticks: { color: "#5f6e85", font: { size: 11 } },
                    },
                    y: {
                        beginAtZero: true,
                        grid: { color: "#eef2f7" },
                        ticks: {
                            color: "#7b8aa1",
                            font: { size: 11 },
                            callback: v => "₹" + Number(v).toLocaleString("en-IN"),
                        },
                    },
                },
            },
        });
    }

    // ==================== MODALS ====================
    function openModal(id) {
        const m = $("#" + id);
        if (!m) return;
        m.classList.remove("hidden");
        document.body.style.overflow = "hidden";
    }

    function closeModal(id) {
        const m = $("#" + id);
        if (!m) return;
        m.classList.add("hidden");
        if (!$$(".modal:not(.hidden)").length) {
            document.body.style.overflow = "";
        }
        if (id === "confirm-modal" && state.confirmResolver) {
            const fn = state.confirmResolver;
            state.confirmResolver = null;
            fn(false);
        }
    }

    function confirmAction({ title = "Confirm action", message, confirmLabel = "Confirm", danger = true }) {
        return new Promise(resolve => {
            state.confirmResolver = resolve;
            $("#confirm-title").textContent = title;
            $("#confirm-message").textContent = message;
            const okBtn = $("#confirm-ok-btn");
            okBtn.textContent = confirmLabel;
            okBtn.className = danger ? "danger-btn" : "primary";
            openModal("confirm-modal");
            okBtn.focus();
        });
    }

    async function openHistoryModal(machineId) {
        const mid = Number(machineId);
        const machine = state.machines.find(m => m.id === mid);
        const fallbackName = state.summary.latest.find(l => l.machine_id === mid)?.machine_name || `Machine #${mid}`;

        state.historyMachineId = mid;
        $("#history-modal-title").textContent = machine ? machine.name : fallbackName;
        $("#history-modal-meta").textContent = machine
            ? `${machine.machine_type} · ${machine.location} · ${machine.status}`
            : "Recent failure risk assessments";
        $("#h-latest").textContent = "—";
        $("#h-avg").textContent = "—";
        $("#h-peak").textContent = "—";
        $("#h-count").textContent = "—";
        $("#history-table").innerHTML = '<tr><td colspan="4" class="table-empty">Loading history…</td></tr>';
        openModal("history-modal");

        try {
            const rows = await api(`/api/history/${mid}`);
            if (!rows.length) {
                $("#h-count").textContent = "0";
                $("#history-table").innerHTML = '<tr><td colspan="4" class="table-empty">No prediction history recorded for this machine yet.</td></tr>';
                renderLineTrendChart("history", "#historyChart", "#history-chart-fallback", [], "No prediction history yet.");
                return;
            }

            const scores = rows.map(r => Number(r.risk_score));
            const avg = scores.reduce((a, b) => a + b, 0) / scores.length;
            const peak = Math.max(...scores);
            $("#h-latest").textContent = `${rows[0].risk_score}%`;
            $("#h-avg").textContent = `${avg.toFixed(1)}%`;
            $("#h-peak").textContent = `${peak}%`;
            $("#h-count").textContent = String(rows.length);

            $("#history-table").innerHTML = rows.map(r => `
        <tr>
          <td>
            <span class="cell-primary">${escapeHtml(formatDateTime(r.predicted_at))}</span>
            <span class="cell-sub">${escapeHtml(formatRelative(r.predicted_at))}</span>
          </td>
          <td><b>${escapeHtml(r.risk_score)}%</b></td>
          <td>${riskTag(r.risk_level)}</td>
          <td class="cell-wrap">${escapeHtml(r.explanation)}</td>
        </tr>
      `).join("");

            renderLineTrendChart("history", "#historyChart", "#history-chart-fallback", rows, "No prediction history yet.");
        } catch (err) {
            $("#history-table").innerHTML = `<tr><td colspan="4" class="table-empty">${escapeHtml(err.message)}</td></tr>`;
            toast(err.message, "error");
        }
    }

    // ==================== SIDEBAR & NAVIGATION ====================
    function setSidebarOpen(open) {
        $("#sidebar")?.classList.toggle("open", open);
        $("#sidebar-backdrop")?.classList.toggle("show", open);
        $("#menu-toggle")?.setAttribute("aria-expanded", String(open));
    }

    function showPage(id, { updateHash = true } = {}) {
        if (!PAGE_META[id]) id = "dashboard";
        state.currentPage = id;

        $$(".page").forEach(p => p.classList.toggle("show", p.id === id));
        $$(".nav").forEach(b => b.classList.toggle("active", b.dataset.page === id));

        $("#page-title").textContent = PAGE_META[id].title;
        $("#page-eyebrow").textContent = PAGE_META[id].eyebrow;

        if (updateHash && window.location.hash !== `#${id}`) {
            history.replaceState(null, "", `#${id}`);
        }

        setSidebarOpen(false);

        if (id === "dashboard") {
            renderDashboard();
        } else if (id === "machines") {
            renderMachines();
        } else if (id === "prediction") {
            syncMachineSelects();
            loadSelectedPredictionTrend();
        } else if (id === "alerts") {
            renderAlerts();
        } else if (id === "damage-map") {
            syncMachineSelects();
            loadDamageMap();
        } else if (id === "maintenance") {
            syncMachineSelects();
            renderMaintenance();
        } else if (id === "model-info") {
            loadModelInfo();
        }
    }

    function goToDamageMap(machineId) {
        showPage("damage-map");
        const sel = $("#damage-machine-select");
        if (sel && machineId != null) {
            sel.value = String(machineId);
            loadDamageMap(machineId);
        }
    }

    function goToPredict(machineId) {
        showPage("prediction");
        const sel = $("#prediction-machine");
        if (sel && machineId != null) {
            sel.value = String(machineId);
            loadSelectedPredictionTrend();
        }
    }

    function goToLogMaintenance(machineId) {
        showPage("maintenance");
        const sel = $("#maintenance-machine");
        if (sel && machineId != null) {
            sel.value = String(machineId);
        }
        $("#maintenance-form")?.scrollIntoView({ behavior: "smooth", block: "start" });
    }

    // ==================== NAV BADGES & SELECT SYNC ====================
    function updateNavBadges() {
        const alertBadge = $("#nav-alerts-badge");
        const openCount = Number(state.summary.open_alerts) || 0;
        if (alertBadge) {
            alertBadge.textContent = String(openCount);
            alertBadge.classList.toggle("hidden", openCount === 0);
        }

        const machinesBadge = $("#nav-machines-count");
        const mCount = state.machines.length || Number(state.summary.machines) || 0;
        if (machinesBadge) {
            machinesBadge.textContent = String(mCount);
            machinesBadge.classList.toggle("hidden", mCount === 0);
        }
    }

    function syncMachineSelects() {
        const opts = state.machines.length
            ? state.machines.map(m =>
                `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)} — ${escapeHtml(m.location)}</option>`
            ).join("")
            : `<option value="">No machines registered</option>`;

        ["#prediction-machine", "#maintenance-machine", "#damage-machine-select"].forEach(selId => {
            const el = $(selId);
            if (!el) return;
            const prev = el.value;
            el.innerHTML = opts;
            if (prev && state.machines.some(m => String(m.id) === prev)) {
                el.value = prev;
            }
        });

        const filterEl = $("#maint-machine-filter");
        if (filterEl) {
            const prevFilter = filterEl.value || state.maintMachine || "All";
            filterEl.innerHTML = `<option value="All">All machines</option>` +
                state.machines.map(m => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)}</option>`).join("");
            if (prevFilter === "All" || state.machines.some(m => String(m.id) === prevFilter)) {
                filterEl.value = prevFilter;
            } else {
                filterEl.value = "All";
                state.maintMachine = "All";
            }
        }
    }

    // ==================== DATA FETCHING ====================
    async function loadSummary() {
        state.summary = await api("/api/summary");
        updateNavBadges();
        if (state.currentPage === "dashboard") renderDashboard();
    }

    async function loadMachines() {
        state.machines = await api("/api/machines");
        syncMachineSelects();
        updateNavBadges();
        if (state.currentPage === "machines") renderMachines();
        if (state.currentPage === "dashboard") renderDashboard();
    }

    async function loadAlerts() {
        state.alerts = await api("/api/alerts");
        if (state.currentPage === "alerts") renderAlerts();
        if (state.currentPage === "dashboard") renderDashboardAlerts();
    }

    async function loadMaintenance() {
        state.maintenance = await api("/api/maintenance");
        if (state.currentPage === "maintenance") renderMaintenance();
    }

    async function refreshAll({ showToastOnSuccess = false } = {}) {
        const btn = $("#refresh-btn");
        const icon = btn?.querySelector(".refresh-icon");
        if (icon) icon.classList.add("spin");
        try {
            await Promise.all([loadSummary(), loadMachines(), loadAlerts(), loadMaintenance()]);
            if (state.currentPage === "prediction") {
                await loadSelectedPredictionTrend();
            }
            markSynced();
            if (showToastOnSuccess) toast("Dashboard data refreshed.", "success", 2000);
        } catch (err) {
            toast(err.message || "Failed to load data.", "error");
        } finally {
            if (icon) icon.classList.remove("spin");
        }
    }

    // ==================== DASHBOARD RENDER ====================
    function getFilteredLatest() {
        const q = state.dashSearch.trim().toLowerCase();
        return state.summary.latest.filter(item => {
            if (state.dashRiskFilter !== "All" && item.risk_level !== state.dashRiskFilter) return false;
            if (q && !(
                item.machine_name.toLowerCase().includes(q) ||
                (item.explanation || "").toLowerCase().includes(q)
            )) return false;
            return true;
        });
    }

    function renderDashboardAlerts() {
        const box = $("#dashboard-alerts-list");
        if (!box) return;
        const openAlerts = state.alerts.filter(a => a.status === "Open").slice(0, 5);
        if (!openAlerts.length) {
            box.innerHTML = `
        <div class="empty-state compact">
          <h3>All clear</h3>
          <p>There are no open warnings right now.</p>
        </div>
      `;
            return;
        }
        box.innerHTML = openAlerts.map(a => `
      <div class="alert-item">
        <div class="alert-item-top">
          <b>${escapeHtml(a.machine_name)}</b>
          ${riskTag(a.risk_level)}
        </div>
        <p>${escapeHtml(a.message)}</p>
        <div class="alert-item-foot">
          <span>${escapeHtml(formatRelative(a.created_at) || formatDateTime(a.created_at))}</span>
          <button type="button" class="link-btn success" data-resolve-alert="${escapeHtml(a.id)}">Resolve</button>
        </div>
      </div>
    `).join("");
    }

    function renderDashboard() {
        const latest = state.summary.latest;
        const runningCount = state.machines.filter(m => m.status === "Running").length;
        const avgRisk = latest.length
            ? latest.reduce((sum, x) => sum + (Number(x.risk_score) || 0), 0) / latest.length
            : null;

        $("#total-machines").textContent = String(state.summary.machines);
        $("#total-machines-sub").textContent = state.machines.length
            ? `${runningCount} running · ${state.machines.length - runningCount} in maintenance`
            : "Registered assets";
        $("#high-risk").textContent = String(state.summary.high_risk);
        $("#open-alerts").textContent = String(state.summary.open_alerts);
        $("#avg-risk").textContent = avgRisk !== null ? `${avgRisk.toFixed(1)}%` : "—";
        $("#avg-risk-sub").textContent = avgRisk !== null
            ? `Across ${latest.length} assessed machine${latest.length === 1 ? "" : "s"}`
            : "Across assessed units";

        renderRiskBarChart();
        renderRiskDoughnutChart();
        renderDashboardAlerts();

        const rows = getFilteredLatest();
        const tbody = $("#latest-table");
        if (!rows.length) {
            tbody.innerHTML = `<tr><td colspan="6" class="table-empty">${latest.length ? "No assessments match your current filter." : "No predictions recorded yet."
                }</td></tr>`;
            return;
        }

        tbody.innerHTML = rows.map(x => {
            const lvl = safeRiskLevel(x.risk_level);
            const score = Math.max(0, Math.min(100, Number(x.risk_score) || 0));
            return `
        <tr>
          <td><span class="cell-primary">${escapeHtml(x.machine_name)}</span></td>
          <td>
            <div class="score-cell">
              <span class="score-num">${score.toFixed(1)}%</span>
              <div class="mini-bar"><span class="${lvl}" style="width:${score}%"></span></div>
            </div>
          </td>
          <td>${riskTag(lvl)}</td>
          <td><div class="cell-truncate" title="${escapeHtml(x.explanation)}">${escapeHtml(x.explanation)}</div></td>
          <td>
            <span class="cell-primary">${escapeHtml(formatDateTime(x.predicted_at))}</span>
            <span class="cell-sub">${escapeHtml(formatRelative(x.predicted_at))}</span>
          </td>
          <td class="col-actions">
            <div class="row-actions">
              <button type="button" class="link-btn" data-damage-map="${escapeHtml(x.machine_id)}">Map</button>
              <button type="button" class="link-btn" data-history="${escapeHtml(x.machine_id)}">History</button>
              <button type="button" class="link-btn" data-predict="${escapeHtml(x.machine_id)}">Assess</button>
            </div>
          </td>
        </tr>
      `;
        }).join("");
    }

    // ==================== MACHINES RENDER ====================
    function getFilteredMachines() {
        const q = state.machinesSearch.trim().toLowerCase();
        return state.machines.filter(m => {
            if (state.machinesStatus !== "All" && m.status !== state.machinesStatus) return false;
            if (q && !(
                m.name.toLowerCase().includes(q) ||
                m.machine_type.toLowerCase().includes(q) ||
                m.location.toLowerCase().includes(q)
            )) return false;
            return true;
        });
    }

    function renderMachines() {
        const total = state.machines.length;
        const running = state.machines.filter(m => m.status === "Running").length;
        const maint = total - running;

        $("#m-stat-total").textContent = String(total);
        $("#m-stat-running").textContent = String(running);
        $("#m-stat-maint").textContent = String(maint);

        const rows = getFilteredMachines();
        $("#machines-count-label").textContent = `Showing ${rows.length} of ${total} registered machine${total === 1 ? "" : "s"}.`;

        const latestById = new Map(state.summary.latest.map(l => [l.machine_id, l]));
        const tbody = $("#machines-table");
        if (!rows.length) {
            tbody.innerHTML = `<tr><td colspan="6" class="table-empty">${total ? "No machines match your search or status filter." : "No machines registered yet. Add one above to get started."
                }</td></tr>`;
            return;
        }

        tbody.innerHTML = rows.map(m => {
            const latest = latestById.get(m.id);
            const riskCell = latest
                ? `${riskTag(latest.risk_level)} <span class="cell-sub" style="display:inline;margin-left:5px">${escapeHtml(latest.risk_score)}%</span>`
                : `<span class="status-pill muted">Not assessed</span>`;
            return `
        <tr>
          <td>
            <span class="cell-primary">${escapeHtml(m.name)}</span>
            <span class="cell-sub">Added ${escapeHtml(formatDate(m.created_at))}</span>
          </td>
          <td>${escapeHtml(m.machine_type)}</td>
          <td>${escapeHtml(m.location)}</td>
          <td>${statusTag(m.status)}</td>
          <td>${riskCell}</td>
          <td class="col-actions">
            <div class="row-actions">
              <button type="button" class="link-btn" data-toggle-status="${escapeHtml(m.id)}" data-next-status="${m.status === "Running" ? "Maintenance" : "Running"}">${m.status === "Running" ? "Set maint." : "Set running"}</button>
              <button type="button" class="link-btn" data-damage-map="${escapeHtml(m.id)}">Map</button>
              <button type="button" class="link-btn" data-predict="${escapeHtml(m.id)}">Predict</button>
              <button type="button" class="link-btn" data-history="${escapeHtml(m.id)}">History</button>
              <button type="button" class="link-btn danger" data-delete-machine="${escapeHtml(m.id)}">Delete</button>
            </div>
          </td>
        </tr>
      `;
        }).join("");
    }

    // ==================== PREDICTION RENDER ====================
    function renderPredictionResult(result, machineId, machineName) {
        const box = $("#prediction-result");
        const lvl = safeRiskLevel(result.risk_level);
        const score = Math.max(0, Math.min(100, Number(result.risk_score) || 0));
        const color = RISK_COLORS[lvl];
        const radius = 84;
        const semiCircumference = Math.PI * radius;
        const dashOffset = semiCircumference * (1 - score / 100);
        const factors = Array.isArray(result.factors) ? result.factors : [];

        box.innerHTML = `
      <div class="gauge-section">
        <div class="eyebrow">MODEL ASSESSMENT</div>
        <div class="gauge-wrap">
          <svg class="gauge-svg" viewBox="0 0 220 130" aria-label="Failure risk gauge showing ${score}%">
            <path d="M 26 112 A 84 84 0 0 1 194 112" fill="none" stroke="#e9eef5" stroke-width="16" stroke-linecap="round"></path>
            <path d="M 26 112 A 84 84 0 0 1 194 112" fill="none" stroke="${color}" stroke-width="16" stroke-linecap="round"
                  stroke-dasharray="${semiCircumference.toFixed(2)}" stroke-dashoffset="${dashOffset.toFixed(2)}"
                  style="transition: stroke-dashoffset 0.55s ease"></path>
          </svg>
          <div class="gauge-center">
            <span class="gauge-score" style="color:${color}">${score.toFixed(1)}%</span>
            ${riskTag(lvl)}
          </div>
        </div>
        <div class="gauge-machine">${escapeHtml(machineName)}</div>
        <p class="gauge-guidance">${escapeHtml(RISK_GUIDANCE[lvl])}</p>
      </div>

      <div class="factors-section">
        <h4>Top contributing indicators</h4>
        <p class="explanation-note">${escapeHtml(result.explanation)}</p>
        ${factors.map(f => {
            const share = Math.max(0, Math.min(100, Number(f.share) || 0));
            return `
            <div class="factor">
              <div class="factor-head">
                <b>${escapeHtml(f.name)}</b>
                <span>${share.toFixed(1)}% relative share · reading: ${escapeHtml(f.value)}</span>
              </div>
              <div class="bar"><span style="width:${share}%;background:${color}"></span></div>
            </div>
          `;
        }).join("")}
      </div>

      ${Array.isArray(result.damage_zones) && result.damage_zones.length ? `
        <div class="factors-section" style="padding-bottom:6px">
          <h4>Likely damage zone preview</h4>
          <div class="damage-stage mini">
            ${buildSchematicSvg(result.schematic_type || "generic", result.damage_zones, result.damage_zones[0].id, { mini: true })}
          </div>
          <p class="explanation-note" style="margin-bottom:0">
            Highest stress area: <b>${escapeHtml(result.damage_zones[0].component)}</b>
            (${escapeHtml(result.damage_zones[0].risk_score)}% zone risk — ${escapeHtml(result.damage_zones[0].sensor_label)}: ${escapeHtml(result.damage_zones[0].value)} ${escapeHtml(result.damage_zones[0].unit)}).
          </p>
        </div>
      ` : ""}

      <div class="result-actions">
        <button type="button" class="primary-outline" data-damage-map="${escapeHtml(machineId)}">Open full damage map</button>
        <button type="button" class="ghost-btn" data-history="${escapeHtml(machineId)}">View history</button>
        <button type="button" class="ghost-btn" data-log-maint="${escapeHtml(machineId)}">Log maintenance</button>
        ${lvl !== "Low" ? `<button type="button" class="primary-outline" data-goto="alerts">Review alerts</button>` : ""}
      </div>
      <small class="result-disclaimer">Demonstration Random Forest output — not a certified industrial failure diagnosis.</small>
    `;
    }

    // ==================== DAMAGE MAP VISUALIZER ====================
    const SCHEMATICS = {
        compressor: {
            body: `
        <!-- Skid base -->
        <rect x="70" y="238" width="520" height="14" rx="4" fill="#1b2d4d" stroke="#5376b0" stroke-width="1.5"/>
        <rect x="115" y="220" width="28" height="18" fill="#243a60" stroke="#5e82bd" stroke-width="1.3"/>
        <rect x="275" y="220" width="28" height="18" fill="#243a60" stroke="#5e82bd" stroke-width="1.3"/>
        <rect x="470" y="220" width="28" height="18" fill="#243a60" stroke="#5e82bd" stroke-width="1.3"/>
        <!-- Motor body (left) -->
        <rect x="92" y="128" width="128" height="92" rx="10" fill="#1e355b" stroke="#85aaff" stroke-width="1.8"/>
        <path d="M110 138v72M126 138v72M142 138v72M158 138v72M174 138v72M190 138v72" stroke="#4f74b3" stroke-width="2"/>
        <rect x="128" y="110" width="52" height="18" rx="3" fill="#223b66" stroke="#7aa0ee" stroke-width="1.4"/>
        <!-- Drive shaft & coupling -->
        <rect x="220" y="164" width="66" height="20" rx="3" fill="#284471" stroke="#8cb1ff" stroke-width="1.6"/>
        <rect x="246" y="156" width="16" height="36" rx="3" fill="#325285" stroke="#9ec0ff" stroke-width="1.5"/>
        <!-- Crankcase & cylinder block (center) -->
        <rect x="286" y="138" width="132" height="82" rx="8" fill="#1e355b" stroke="#85aaff" stroke-width="1.8"/>
        <rect x="308" y="76" width="88" height="62" rx="6" fill="#223b66" stroke="#8eb3ff" stroke-width="1.8"/>
        <path d="M312 90h80M312 104h80M312 118h80" stroke="#567fc0" stroke-width="2.2"/>
        <!-- Intake filter -->
        <rect x="260" y="88" width="34" height="30" rx="5" fill="#1b3054" stroke="#7aa0ee" stroke-width="1.5"/>
        <line x1="294" y1="103" x2="308" y2="103" stroke="#8eb3ff" stroke-width="4"/>
        <!-- Discharge pipe & receiver tank (right) -->
        <path d="M396 98h78v28" fill="none" stroke="#7ba4f0" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>
        <rect x="436" y="126" width="128" height="94" rx="28" fill="#1d3357" stroke="#85aaff" stroke-width="1.8"/>
        <line x1="464" y1="128" x2="464" y2="218" stroke="#3c5e96" stroke-width="1.5"/>
        <line x1="536" y1="128" x2="536" y2="218" stroke="#3c5e96" stroke-width="1.5"/>
        <circle cx="500" cy="112" r="14" fill="#142642" stroke="#8eb3ff" stroke-width="1.5"/>
        <line x1="500" y1="112" x2="508" y2="104" stroke="#d5e4ff" stroke-width="1.8" stroke-linecap="round"/>
      `,
            spots: {
                thermal: { x: 352, y: 102, lx: 352, ly: 32, short: "Compression Chamber" },
                bearings: { x: 300, y: 184, lx: 220, ly: 274, short: "Crank Bearings" },
                pressure: { x: 468, y: 112, lx: 560, ly: 42, short: "Discharge Valve" },
                rotor: { x: 254, y: 174, lx: 120, ly: 46, short: "Rotor & Shaft" },
                wear: { x: 275, y: 102, lx: 486, ly: 274, short: "Intake & Rings" },
            },
        },
        pump: {
            body: `
        <!-- Baseplate -->
        <rect x="75" y="236" width="510" height="14" rx="4" fill="#1b2d4d" stroke="#5376b0" stroke-width="1.5"/>
        <!-- Electric motor -->
        <rect x="96" y="132" width="146" height="90" rx="10" fill="#1e355b" stroke="#85aaff" stroke-width="1.8"/>
        <path d="M116 142v70M136 142v70M156 142v70M176 142v70M196 142v70M216 142v70" stroke="#4f74b3" stroke-width="2"/>
        <rect x="142" y="222" width="56" height="14" fill="#243a60" stroke="#5e82bd" stroke-width="1.3"/>
        <!-- Coupling & bearing pedestal -->
        <rect x="242" y="168" width="132" height="18" rx="3" fill="#2b4875" stroke="#9ec0ff" stroke-width="1.6"/>
        <rect x="272" y="150" width="24" height="54" rx="4" fill="#325285" stroke="#9ec0ff" stroke-width="1.5"/>
        <rect x="316" y="146" width="52" height="76" rx="6" fill="#203961" stroke="#85aaff" stroke-width="1.6"/>
        <rect x="326" y="222" width="32" height="14" fill="#243a60" stroke="#5e82bd" stroke-width="1.3"/>
        <!-- Volute pump casing -->
        <circle cx="448" cy="172" r="56" fill="#1d3357" stroke="#85aaff" stroke-width="2"/>
        <circle cx="448" cy="172" r="34" fill="#142642" stroke="#5c84c7" stroke-width="1.6"/>
        <!-- Impeller blades -->
        <path d="M448 138v68M414 172h68M424 148l48 48M472 148l-48 48" stroke="#7aa2ee" stroke-width="3" stroke-linecap="round"/>
        <circle cx="448" cy="172" r="10" fill="#2b4875" stroke="#c3d7ff" stroke-width="1.6"/>
        <!-- Suction & discharge pipes -->
        <rect x="502" y="154" width="68" height="34" rx="3" fill="#1b3054" stroke="#85aaff" stroke-width="1.8"/>
        <rect x="430" y="64" width="36" height="56" rx="3" fill="#1b3054" stroke="#85aaff" stroke-width="1.8"/>
        <rect x="422" y="56" width="52" height="10" rx="2" fill="#2d4c7d" stroke="#a6c6ff" stroke-width="1.4"/>
      `,
            spots: {
                thermal: { x: 422, y: 132, lx: 222, ly: 42, short: "Casing & Jacket" },
                bearings: { x: 342, y: 176, lx: 230, ly: 274, short: "Shaft Bearings" },
                pressure: { x: 448, y: 84, lx: 550, ly: 48, short: "Impeller & Seals" },
                rotor: { x: 284, y: 176, lx: 95, ly: 46, short: "Drive Shaft" },
                wear: { x: 484, y: 184, lx: 520, ly: 274, short: "Wear Rings" },
            },
        },
        motor: {
            body: `
        <!-- Mounting feet -->
        <rect x="135" y="232" width="390" height="14" rx="4" fill="#1b2d4d" stroke="#5376b0" stroke-width="1.5"/>
        <rect x="180" y="210" width="44" height="22" fill="#243a60" stroke="#648ad0" stroke-width="1.4"/>
        <rect x="378" y="210" width="44" height="22" fill="#243a60" stroke="#648ad0" stroke-width="1.4"/>
        <!-- Cooling fan cowl (left) -->
        <path d="M120 112 h42 v102 h-42 a20 20 0 0 1 -20 -20 v-62 a20 20 0 0 1 20 -20 z" fill="#1b3054" stroke="#7aa2ee" stroke-width="1.8"/>
        <path d="M116 126v74M132 126v74M148 126v74" stroke="#4569a6" stroke-width="2"/>
        <!-- Stator frame (center) -->
        <rect x="162" y="96" width="276" height="118" rx="10" fill="#1e355b" stroke="#85aaff" stroke-width="2"/>
        <path d="M174 114h252M174 130h252M174 146h252M174 162h252M174 178h252M174 194h252" stroke="#4e74b5" stroke-width="2.2"/>
        <!-- Terminal box (top) -->
        <rect x="242" y="64" width="92" height="32" rx="4" fill="#223b66" stroke="#8eb3ff" stroke-width="1.8"/>
        <!-- Drive-end bell & shaft -->
        <rect x="438" y="114" width="42" height="82" rx="8" fill="#223b66" stroke="#85aaff" stroke-width="1.8"/>
        <rect x="480" y="142" width="92" height="26" rx="3" fill="#2c4a79" stroke="#a6c6ff" stroke-width="1.8"/>
        <rect x="524" y="138" width="16" height="8" rx="2" fill="#9ec0ff"/>
      `,
            spots: {
                thermal: { x: 300, y: 152, lx: 112, ly: 40, short: "Stator Windings" },
                bearings: { x: 458, y: 155, lx: 500, ly: 274, short: "DE/NDE Bearings" },
                pressure: { x: 288, y: 80, lx: 430, ly: 36, short: "Air Duct & Box" },
                rotor: { x: 526, y: 155, lx: 560, ly: 100, short: "Rotor Shaft" },
                wear: { x: 132, y: 164, lx: 170, ly: 274, short: "Insulation & Gear" },
            },
        },
        conveyor: {
            body: `
        <!-- Support legs -->
        <rect x="108" y="186" width="18" height="62" rx="2" fill="#20365c" stroke="#5e82bd" stroke-width="1.4"/>
        <rect x="318" y="186" width="18" height="62" rx="2" fill="#20365c" stroke="#5e82bd" stroke-width="1.4"/>
        <rect x="530" y="186" width="18" height="62" rx="2" fill="#20365c" stroke="#5e82bd" stroke-width="1.4"/>
        <rect x="76" y="244" width="510" height="8" rx="3" fill="#172744" stroke="#4d6fa6" stroke-width="1.2"/>
        <!-- Main belt loop -->
        <rect x="76" y="122" width="508" height="66" rx="33" fill="#192c4d" stroke="#85aaff" stroke-width="3"/>
        <rect x="92" y="136" width="476" height="38" rx="19" fill="#111f38" stroke="#3c5e96" stroke-width="1.4"/>
        <!-- Head & tail rollers -->
        <circle cx="110" cy="155" r="24" fill="#264270" stroke="#9ec0ff" stroke-width="2"/>
        <circle cx="110" cy="155" r="8" fill="#142642" stroke="#c3d7ff" stroke-width="1.5"/>
        <circle cx="550" cy="155" r="24" fill="#264270" stroke="#9ec0ff" stroke-width="2"/>
        <circle cx="550" cy="155" r="8" fill="#142642" stroke="#c3d7ff" stroke-width="1.5"/>
        <!-- Idler rollers -->
        <circle cx="220" cy="155" r="11" fill="#203961" stroke="#6c94d8" stroke-width="1.5"/>
        <circle cx="330" cy="155" r="11" fill="#203961" stroke="#6c94d8" stroke-width="1.5"/>
        <circle cx="440" cy="155" r="11" fill="#203961" stroke="#6c94d8" stroke-width="1.5"/>
        <!-- Drive motor & gearbox -->
        <rect x="492" y="192" width="84" height="44" rx="7" fill="#1e355b" stroke="#8eb3ff" stroke-width="1.8"/>
        <rect x="200" y="192" width="70" height="24" rx="4" fill="#1d3357" stroke="#7aa2ee" stroke-width="1.5"/>
        <!-- Sample cargo boxes on belt -->
        <rect x="172" y="92" width="54" height="30" rx="3" fill="#25406b" stroke="#7aa2ee" stroke-width="1.4"/>
        <rect x="292" y="86" width="66" height="36" rx="3" fill="#25406b" stroke="#7aa2ee" stroke-width="1.4"/>
        <rect x="412" y="94" width="48" height="28" rx="3" fill="#25406b" stroke="#7aa2ee" stroke-width="1.4"/>
      `,
            spots: {
                thermal: { x: 534, y: 214, lx: 495, ly: 274, short: "Drive Gearbox" },
                bearings: { x: 110, y: 155, lx: 112, ly: 42, short: "Roller Bearings" },
                pressure: { x: 235, y: 204, lx: 215, ly: 274, short: "Belt Tensioner" },
                rotor: { x: 550, y: 155, lx: 545, ly: 42, short: "Drive Pulley" },
                wear: { x: 330, y: 122, lx: 330, ly: 34, short: "Belt & Strips" },
            },
        },
        generic: {
            body: `
        <rect x="85" y="232" width="490" height="16" rx="4" fill="#1b2d4d" stroke="#5376b0" stroke-width="1.5"/>
        <rect x="128" y="98" width="240" height="134" rx="12" fill="#1e355b" stroke="#85aaff" stroke-width="2"/>
        <path d="M150 118h196M150 138h196M150 158h196M150 178h196" stroke="#4f74b3" stroke-width="2"/>
        <rect x="368" y="142" width="76" height="44" rx="6" fill="#243e6a" stroke="#9ec0ff" stroke-width="1.8"/>
        <rect x="444" y="114" width="96" height="118" rx="10" fill="#1c3255" stroke="#85aaff" stroke-width="1.8"/>
        <circle cx="492" cy="173" r="28" fill="#142642" stroke="#7aa2ee" stroke-width="1.8"/>
        <rect x="195" y="66" width="106" height="32" rx="5" fill="#223b66" stroke="#8eb3ff" stroke-width="1.8"/>
      `,
            spots: {
                thermal: { x: 248, y: 144, lx: 118, ly: 40, short: "Thermal Core" },
                bearings: { x: 406, y: 164, lx: 220, ly: 274, short: "Bearings & Mounts" },
                pressure: { x: 248, y: 82, lx: 430, ly: 34, short: "Valves & Seals" },
                rotor: { x: 492, y: 173, lx: 560, ly: 66, short: "Drive Shaft" },
                wear: { x: 492, y: 212, lx: 490, ly: 274, short: "Wear Parts" },
            },
        },
    };

    function buildSchematicSvg(schematicType, zones, activeZoneId, { mini = false } = {}) {
        const spec = SCHEMATICS[schematicType] || SCHEMATICS.generic;
        const zoneById = new Map(zones.map(z => [z.id, z]));

        const markers = Object.entries(spec.spots).map(([zid, pt]) => {
            const z = zoneById.get(zid);
            if (!z) return "";
            const lvl = safeRiskLevel(z.risk_level);
            const col = RISK_COLORS[lvl];
            const isSelected = zid === activeZoneId;
            const pillW = Math.min(156, Math.max(96, pt.short.length * 6.8 + 44));
            const pillX = Math.max(10, Math.min(650 - pillW, pt.lx - pillW / 2));
            const pillY = pt.ly - 13;

            return `
        <g class="dm-hotspot ${lvl} ${isSelected ? "selected" : ""}" data-zone-id="${escapeHtml(zid)}" role="button" tabindex="0" aria-label="${escapeHtml(z.component)} ${z.risk_score}% risk">
          ${!mini ? `
            <line x1="${pt.x}" y1="${pt.y}" x2="${pt.lx}" y2="${pt.ly}" stroke="${col}" stroke-opacity="0.7" stroke-width="1.5" stroke-dasharray="4 3"></line>
            <rect x="${pillX}" y="${pillY}" width="${pillW}" height="24" rx="6" fill="rgba(12,22,42,0.92)" stroke="${col}" stroke-width="${isSelected ? 2 : 1.2}"></rect>
            <text x="${pillX + pillW / 2}" y="${pillY + 15.5}" text-anchor="middle" fill="#f1f6ff" font-size="10.5" font-weight="600" font-family="Segoe UI, Arial, sans-serif">${escapeHtml(pt.short)} · ${Math.round(z.risk_score)}%</text>
          ` : ""}
          <circle class="pulse-ring" cx="${pt.x}" cy="${pt.y}" r="${lvl === "High" ? 15 : 12}" fill="${col}" fill-opacity="0.35"></circle>
          <circle class="core-ring" cx="${pt.x}" cy="${pt.y}" r="${lvl === "High" ? 9 : 7.5}" fill="${col}" stroke="rgba(255,255,255,0.65)" stroke-width="1.6"></circle>
        </g>
      `;
        }).join("");

        return `
      <svg class="damage-svg" viewBox="0 0 660 298" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Interactive machine damage map">
        ${spec.body}
        ${markers}
      </svg>
    `;
    }

    function renderDamageZoneDetail(zone, machine) {
        const panel = $("#damage-zone-detail");
        if (!panel) return;
        if (!zone) {
            panel.innerHTML = `<div class="empty-state compact"><h3>No zone selected</h3><p>Click a hotspot on the schematic to inspect its diagnostics.</p></div>`;
            return;
        }
        const lvl = safeRiskLevel(zone.risk_level);
        const col = RISK_COLORS[lvl];
        const repairDesc = `Inspect ${zone.component}: ${zone.recommended_action}`;
        panel.innerHTML = `
      <div class="dm-detail-head">
        <div>
          <div class="eyebrow">SELECTED FAULT ZONE</div>
          <h3>${escapeHtml(zone.component)}</h3>
        </div>
        ${riskTag(lvl)}
      </div>
      <div class="dm-score-row">
        <div class="dm-metric-box">
          <small>Estimated damage risk</small>
          <b style="color:${col}">${zone.risk_score.toFixed(1)}%</b>
        </div>
        <div class="dm-metric-box">
          <small>Component health</small>
          <b>${zone.health_score.toFixed(1)}%</b>
        </div>
      </div>
      <div class="bar" style="margin-bottom:10px"><span style="width:${zone.risk_score}%;background:${col}"></span></div>
      <div class="dm-kv"><span>Driven by sensor</span><b>${escapeHtml(zone.sensor_label)}</b></div>
      <div class="dm-kv"><span>Latest reading</span><b>${escapeHtml(zone.value)} ${escapeHtml(zone.unit)}</b></div>
      <div class="dm-kv"><span>Normal target range</span><b>${escapeHtml(zone.normal_range)}</b></div>
      <div class="dm-block">
        <h4>Likely failure mode</h4>
        <p>${escapeHtml(zone.failure_mode)}</p>
      </div>
      <div class="dm-block">
        <h4>Recommended inspection</h4>
        <p>${escapeHtml(zone.recommended_action)}</p>
      </div>
      <div class="dm-detail-actions">
        <button type="button" class="primary" data-log-repair-machine="${escapeHtml(machine.id)}" data-log-repair-desc="${escapeHtml(repairDesc)}">Log repair for this part</button>
        <button type="button" class="ghost-btn" data-predict="${escapeHtml(machine.id)}">Re-assess</button>
      </div>
    `;
    }

    function renderDamageMap() {
        const data = state.damageData;
        const stage = $("#damage-svg-stage");
        const badge = $("#dm-overall-badge");
        const tbody = $("#damage-zones-table");
        if (!stage || !tbody) return;

        if (!data || !data.machine) {
            stage.innerHTML = `<div class="empty-state compact"><h3>No machines available</h3><p>Register a machine first to view its damage map.</p></div>`;
            tbody.innerHTML = `<tr><td colspan="7" class="table-empty">No machine selected.</td></tr>`;
            return;
        }

        $("#dm-machine-title").textContent = `${data.machine.name} — ${data.machine.machine_type}`;
        $("#dm-machine-meta").textContent = `${data.machine.location} · Status: ${data.machine.status}`;

        if (!data.has_reading) {
            badge.innerHTML = `<span class="status-pill muted">No readings</span>`;
            stage.innerHTML = `
        <div class="empty-state compact">
          <h3>No sensor readings yet</h3>
          <p>Run a failure prediction for <b>${escapeHtml(data.machine.name)}</b> to highlight component stress zones.</p>
          <button type="button" class="primary" style="margin-top:12px" data-predict="${escapeHtml(data.machine.id)}">Run prediction now</button>
        </div>
      `;
            $("#dm-reading-time").textContent = "Run an assessment to populate zone scores.";
            tbody.innerHTML = `<tr><td colspan="7" class="table-empty">No readings recorded for this machine yet.</td></tr>`;
            renderDamageZoneDetail(null, data.machine);
            return;
        }

        badge.innerHTML = `${riskTag(data.overall_level)} <b style="margin-left:6px;font-size:13px">${escapeHtml(data.overall_risk)}%</b>`;
        $("#dm-reading-time").textContent = `Based on reading recorded ${formatDateTime(data.reading.recorded_at)} (${formatRelative(data.reading.recorded_at)}).`;

        if (!state.selectedZoneId || !data.zones.some(z => z.id === state.selectedZoneId)) {
            state.selectedZoneId = data.zones[0]?.id || null;
        }

        stage.innerHTML = buildSchematicSvg(data.schematic_type, data.zones, state.selectedZoneId);
        const activeZone = data.zones.find(z => z.id === state.selectedZoneId) || data.zones[0];
        renderDamageZoneDetail(activeZone, data.machine);

        tbody.innerHTML = data.zones.map(z => {
            const lvl = safeRiskLevel(z.risk_level);
            const isSelected = z.id === state.selectedZoneId;
            return `
        <tr class="${isSelected ? "dm-row-active" : ""}" data-zone-id="${escapeHtml(z.id)}" style="cursor:pointer">
          <td><span class="cell-primary">${escapeHtml(z.component)}</span></td>
          <td>${escapeHtml(z.sensor_label)}</td>
          <td><b>${escapeHtml(z.value)} ${escapeHtml(z.unit)}</b></td>
          <td style="color:#6b7a90">${escapeHtml(z.normal_range)}</td>
          <td>
            <div class="score-cell">
              <span class="score-num">${z.risk_score.toFixed(1)}%</span>
              <div class="mini-bar"><span class="${lvl}" style="width:${z.risk_score}%"></span></div>
            </div>
          </td>
          <td>${riskTag(lvl)}</td>
          <td class="col-actions">
            <button type="button" class="link-btn" data-zone-id="${escapeHtml(z.id)}">Inspect</button>
          </td>
        </tr>
      `;
        }).join("");
    }

    async function loadDamageMap(explicitMid) {
        const sel = $("#damage-machine-select");
        const mid = explicitMid ?? sel?.value ?? state.machines[0]?.id;
        if (!mid) {
            state.damageData = null;
            renderDamageMap();
            return;
        }
        if (sel && String(sel.value) !== String(mid)) sel.value = String(mid);
        try {
            state.damageData = await api(`/api/damage-map/${mid}`);
            state.selectedZoneId = state.damageData.primary_zone?.id || null;
            renderDamageMap();
        } catch (err) {
            toast(err.message, "error");
        }
    }

    // ==================== MODEL INSIGHTS ====================
    function renderModelInfo() {
        const info = state.modelInfo;
        if (!info) return;
        const m = info.metrics || {};
        const fmtPct = v => (typeof v === "number" ? `${(v * 100).toFixed(1)}%` : "—");

        $("#mi-accuracy").textContent = fmtPct(m.accuracy);
        $("#mi-precision").textContent = fmtPct(m.precision);
        $("#mi-recall").textContent = fmtPct(m.recall);
        $("#mi-roc-auc").textContent = typeof m.roc_auc === "number" ? m.roc_auc.toFixed(3) : "—";
        $("#mi-f1-sub").textContent = `F1-Score: ${fmtPct(m.f1_score)}`;
        $("#mi-dataset-label").textContent = m.dataset || "Synthetic stratified evaluation";
        $("#mi-algo-subtitle").textContent = `${info.algorithm} · n_estimators=${info.parameters?.n_estimators}, max_depth=${info.parameters?.max_depth}, class_weight=${info.parameters?.class_weight}`;
        if (info.disclaimer) {
            $("#mi-disclaimer").innerHTML = `<b>Research transparency:</b> ${escapeHtml(info.disclaimer)}`;
        }

        // Feature importances chart
        const canvas = $("#featureImportanceChart");
        const fallback = $("#mi-fi-fallback");
        const feats = info.features || [];
        if (canvas && fallback) {
            if (!hasChartJs() || !feats.length) {
                destroyChart("featImp");
                canvas.classList.add("hidden");
                fallback.classList.remove("hidden");
                renderFallbackBars(fallback, feats.map(f => ({ label: f.label, value: f.importance })), "%");
            } else {
                canvas.classList.remove("hidden");
                fallback.classList.add("hidden");
                destroyChart("featImp");
                state.charts.featImp = new Chart(canvas, {
                    type: "bar",
                    data: {
                        labels: feats.map(f => f.label),
                        datasets: [{
                            label: "Importance (%)",
                            data: feats.map(f => f.importance),
                            backgroundColor: "#315ee8",
                            borderRadius: 7,
                            maxBarThickness: 40,
                        }],
                    },
                    options: {
                        indexAxis: "y",
                        responsive: true,
                        maintainAspectRatio: false,
                        plugins: {
                            legend: { display: false },
                            tooltip: { callbacks: { label: ctx => `Importance: ${ctx.parsed.x}%` } },
                        },
                        scales: {
                            x: { beginAtZero: true, grid: { color: "#eef2f7" }, ticks: { color: "#7b8aa1", callback: v => `${v}%` } },
                            y: { grid: { display: false }, ticks: { color: "#42526b", font: { size: 12, weight: "600" } } },
                        },
                    },
                });
            }
        }

        // Confusion matrix
        const cm = m.confusion_matrix || [[0, 0], [0, 0]];
        $("#mi-confusion-matrix").innerHTML = `
      <div></div>
      <div class="cm-axis">Pred: Healthy</div>
      <div class="cm-axis">Pred: Failure</div>
      <div class="cm-axis">Actual:<br>Healthy</div>
      <div class="cm-cell cm-good"><b>${cm[0][0]}</b><small>True Negative</small></div>
      <div class="cm-cell cm-warn"><b>${cm[0][1]}</b><small>False Positive</small></div>
      <div class="cm-axis">Actual:<br>Failure</div>
      <div class="cm-cell cm-warn"><b>${cm[1][0]}</b><small>False Negative</small></div>
      <div class="cm-cell cm-good"><b>${cm[1][1]}</b><small>True Positive</small></div>
    `;

        // Specs
        $("#mi-spec-grid").innerHTML = [
            ["Algorithm", info.algorithm],
            ["Trees / Max Depth", `${info.parameters?.n_estimators} / ${info.parameters?.max_depth}`],
            ["Class Weighting", info.parameters?.class_weight],
            ["Low Risk Threshold", info.risk_thresholds?.low || "< 40%"],
            ["Medium Risk Threshold", info.risk_thresholds?.medium || "40% – 69.9%"],
            ["High Risk Threshold", info.risk_thresholds?.high || ">= 70%"],
        ].map(([k, v]) => `<div class="spec-item"><small>${escapeHtml(k)}</small><b>${escapeHtml(v)}</b></div>`).join("");
    }

    async function loadModelInfo() {
        try {
            state.modelInfo = await api("/api/model-info");
            renderModelInfo();
        } catch (err) {
            toast(err.message, "error");
        }
    }

    async function loadSelectedPredictionTrend() {
        const sel = $("#prediction-machine");
        const sub = $("#pred-history-subtitle");
        const histBtn = $("#open-selected-history-btn");
        const mid = sel?.value;
        if (!mid) {
            if (sub) sub.textContent = "Register a machine to inspect its prediction history.";
            if (histBtn) histBtn.classList.add("hidden");
            renderLineTrendChart("predTrend", "#predTrendChart", "#pred-trend-fallback", [], "Select a machine to view its risk trend.");
            return;
        }

        const machine = state.machines.find(m => String(m.id) === String(mid));
        if (sub) sub.textContent = machine ? `Last 20 predictions for ${machine.name}` : "Recent machine predictions";
        if (histBtn) histBtn.classList.remove("hidden");

        try {
            const rows = await api(`/api/history/${mid}`);
            renderLineTrendChart("predTrend", "#predTrendChart", "#pred-trend-fallback", rows, "No historical predictions for this machine yet.");
        } catch (err) {
            toast(err.message, "error");
        }
    }

    // ==================== ALERTS RENDER ====================
    function getFilteredAlerts() {
        const q = state.alertsSearch.trim().toLowerCase();
        return state.alerts.filter(a => {
            if (state.alertsStatus !== "All" && a.status !== state.alertsStatus) return false;
            if (state.alertsRisk !== "All" && a.risk_level !== state.alertsRisk) return false;
            if (q && !(
                a.machine_name.toLowerCase().includes(q) ||
                a.message.toLowerCase().includes(q)
            )) return false;
            return true;
        });
    }

    function renderAlerts() {
        const total = state.alerts.length;
        const openRows = state.alerts.filter(a => a.status === "Open");
        const resolved = total - openRows.length;
        const highOpen = openRows.filter(a => a.risk_level === "High").length;

        $("#a-stat-total").textContent = String(total);
        $("#a-stat-open").textContent = String(openRows.length);
        $("#a-stat-resolved").textContent = String(resolved);
        $("#a-stat-high").textContent = String(highOpen);

        const resolveAllBtn = $("#resolve-all-btn");
        if (resolveAllBtn) {
            resolveAllBtn.classList.toggle("hidden", openRows.length === 0);
            resolveAllBtn.textContent = `Resolve all open (${openRows.length})`;
        }

        const rows = getFilteredAlerts();
        const tbody = $("#alerts-table");
        if (!rows.length) {
            tbody.innerHTML = `<tr><td colspan="6" class="table-empty">${total ? "No alerts match your current filters." : "No alerts have been generated yet."
                }</td></tr>`;
            return;
        }

        tbody.innerHTML = rows.map(a => `
      <tr>
        <td><span class="cell-primary">${escapeHtml(a.machine_name)}</span></td>
        <td>${riskTag(a.risk_level)}</td>
        <td class="cell-wrap">${escapeHtml(a.message)}</td>
        <td>
          <span class="cell-primary">${escapeHtml(formatDateTime(a.created_at))}</span>
          <span class="cell-sub">${escapeHtml(formatRelative(a.created_at))}</span>
        </td>
        <td>${statusTag(a.status)}</td>
        <td class="col-actions">
          <div class="row-actions">
            ${a.status === "Open"
                ? `<button type="button" class="link-btn success" data-resolve-alert="${escapeHtml(a.id)}">Resolve</button>`
                : `<button type="button" class="link-btn" data-reopen-alert="${escapeHtml(a.id)}">Reopen</button>`}
            <button type="button" class="link-btn" data-history="${escapeHtml(a.machine_id)}">History</button>
            <button type="button" class="link-btn danger" data-delete-alert="${escapeHtml(a.id)}">Delete</button>
          </div>
        </td>
      </tr>
    `).join("");
    }

    // ==================== MAINTENANCE RENDER ====================
    function getFilteredMaintenance() {
        const q = state.maintSearch.trim().toLowerCase();
        return state.maintenance.filter(x => {
            if (state.maintMachine !== "All" && String(x.machine_id) !== state.maintMachine) return false;
            if (q && !(
                x.machine_name.toLowerCase().includes(q) ||
                x.description.toLowerCase().includes(q) ||
                x.technician.toLowerCase().includes(q)
            )) return false;
            return true;
        });
    }

    function renderMaintenance() {
        const total = state.maintenance.length;
        const totalCost = state.maintenance.reduce((sum, x) => sum + (Number(x.cost) || 0), 0);
        const uniqueMachines = new Set(state.maintenance.map(x => x.machine_id)).size;
        const latestDate = state.maintenance.length
            ? [...state.maintenance].sort((a, b) => (b.service_date || "").localeCompare(a.service_date || ""))[0].service_date
            : null;

        $("#mt-stat-total").textContent = String(total);
        $("#mt-stat-cost").textContent = formatCurrency(totalCost);
        $("#mt-stat-machines").textContent = String(uniqueMachines);
        $("#mt-stat-latest").textContent = latestDate ? formatDate(latestDate) : "—";

        renderMaintCostChart();

        const rows = getFilteredMaintenance();
        $("#maintenance-count-label").textContent = `Showing ${rows.length} of ${total} service record${total === 1 ? "" : "s"}.`;

        const tbody = $("#maintenance-table");
        if (!rows.length) {
            tbody.innerHTML = `<tr><td colspan="6" class="table-empty">${total ? "No maintenance records match your current filter." : "No maintenance records logged yet."
                }</td></tr>`;
            return;
        }

        tbody.innerHTML = rows.map(x => `
      <tr>
        <td><span class="cell-primary">${escapeHtml(x.machine_name)}</span></td>
        <td style="white-space:nowrap">${escapeHtml(formatDate(x.service_date))}</td>
        <td class="cell-wrap">${escapeHtml(x.description)}</td>
        <td>${escapeHtml(x.technician)}</td>
        <td class="col-num"><b>${escapeHtml(formatCurrency(x.cost))}</b></td>
        <td class="col-actions">
          <div class="row-actions">
            <button type="button" class="link-btn" data-history="${escapeHtml(x.machine_id)}">History</button>
            <button type="button" class="link-btn danger" data-delete-maint="${escapeHtml(x.id)}">Delete</button>
          </div>
        </td>
      </tr>
    `).join("");
    }

    // ==================== ACTIONS ====================
    async function handleDeleteMachine(mid) {
        const m = state.machines.find(x => String(x.id) === String(mid));
        const ok = await confirmAction({
            title: "Delete machine?",
            message: `Remove "${m ? m.name : "this machine"}" along with all its readings, predictions, alerts, and maintenance logs? This action cannot be undone.`,
            confirmLabel: "Delete machine",
            danger: true,
        });
        if (!ok) return;
        try {
            await api(`/api/machines/${mid}`, { method: "DELETE" });
            toast("Machine and related records deleted.", "success");
            await refreshAll();
        } catch (err) {
            toast(err.message, "error");
        }
    }

    async function handleToggleMachineStatus(mid, nextStatus) {
        try {
            await api(`/api/machines/${mid}`, {
                method: "PATCH",
                body: JSON.stringify({ status: nextStatus }),
            });
            toast(`Machine status updated to ${nextStatus}.`, "success");
            await Promise.all([loadMachines(), loadSummary()]);
        } catch (err) {
            toast(err.message, "error");
        }
    }

    async function handleResolveAlert(aid) {
        try {
            await api(`/api/alerts/${aid}`, {
                method: "PATCH",
                body: JSON.stringify({ status: "Resolved" }),
            });
            toast("Alert marked as resolved.", "success");
            await Promise.all([loadAlerts(), loadSummary()]);
        } catch (err) {
            toast(err.message, "error");
        }
    }

    async function handleReopenAlert(aid) {
        try {
            await api(`/api/alerts/${aid}`, {
                method: "PATCH",
                body: JSON.stringify({ status: "Open" }),
            });
            toast("Alert reopened.", "info");
            await Promise.all([loadAlerts(), loadSummary()]);
        } catch (err) {
            toast(err.message, "error");
        }
    }

    async function handleDeleteAlert(aid) {
        const ok = await confirmAction({
            title: "Delete alert?",
            message: "Permanently remove this alert record from history?",
            confirmLabel: "Delete alert",
            danger: true,
        });
        if (!ok) return;
        try {
            await api(`/api/alerts/${aid}`, { method: "DELETE" });
            toast("Alert deleted.", "success");
            await Promise.all([loadAlerts(), loadSummary()]);
        } catch (err) {
            toast(err.message, "error");
        }
    }

    async function handleDeleteMaintenance(lid) {
        const ok = await confirmAction({
            title: "Delete maintenance record?",
            message: "Permanently remove this service record?",
            confirmLabel: "Delete record",
            danger: true,
        });
        if (!ok) return;
        try {
            await api(`/api/maintenance/${lid}`, { method: "DELETE" });
            toast("Maintenance record deleted.", "success");
            await Promise.all([loadMaintenance(), loadSummary()]);
        } catch (err) {
            toast(err.message, "error");
        }
    }

    async function handleResolveAllAlerts() {
        const openAlerts = state.alerts.filter(a => a.status === "Open");
        if (!openAlerts.length) return;
        const ok = await confirmAction({
            title: "Resolve all open alerts?",
            message: `Mark all ${openAlerts.length} open warning${openAlerts.length === 1 ? "" : "s"} as resolved?`,
            confirmLabel: "Resolve all",
            danger: false,
        });
        if (!ok) return;

        const btn = $("#resolve-all-btn");
        setButtonLoading(btn, true, "Resolving…");
        try {
            const res = await api("/api/alerts/resolve-all", { method: "POST" });
            await Promise.all([loadAlerts(), loadSummary()]);
            const count = Number(res.resolved) || 0;
            toast(`Resolved ${count} open alert${count === 1 ? "" : "s"}.`, "success");
        } catch (err) {
            toast(err.message, "error");
        } finally {
            setButtonLoading(btn, false);
        }
    }

    // ==================== EVENT BINDING ====================
    function bindEvents() {
        // Sidebar navigation
        $$(".nav").forEach(btn => btn.addEventListener("click", () => showPage(btn.dataset.page)));

        // Mobile drawer
        $("#menu-toggle")?.addEventListener("click", () => {
            const isOpen = $("#sidebar").classList.contains("open");
            setSidebarOpen(!isOpen);
        });
        $("#sidebar-backdrop")?.addEventListener("click", () => setSidebarOpen(false));

        // Refresh button
        $("#refresh-btn")?.addEventListener("click", () => refreshAll({ showToastOnSuccess: true }));

        // Sign out button
        $("#logout-btn")?.addEventListener("click", async () => {
            try {
                await api("/api/auth/logout", { method: "POST" });
            } finally {
                window.location.href = "/login";
            }
        });

        // Damage map controls
        $("#damage-machine-select")?.addEventListener("change", e => loadDamageMap(e.target.value));
        $("#damage-assess-btn")?.addEventListener("click", () => {
            const mid = $("#damage-machine-select")?.value;
            goToPredict(mid || null);
        });

        // Delegated clicks for dynamic elements
        document.addEventListener("click", e => {
            const gotoEl = e.target.closest("[data-goto]");
            if (gotoEl) {
                showPage(gotoEl.dataset.goto);
                return;
            }
            const histEl = e.target.closest("[data-history]");
            if (histEl) {
                openHistoryModal(histEl.dataset.history);
                return;
            }
            const predEl = e.target.closest("[data-predict]");
            if (predEl) {
                goToPredict(predEl.dataset.predict);
                return;
            }
            const damageMapEl = e.target.closest("[data-damage-map]");
            if (damageMapEl) {
                goToDamageMap(damageMapEl.dataset.damageMap);
                return;
            }
            const zoneEl = e.target.closest("[data-zone-id]");
            if (zoneEl && state.damageData?.has_reading) {
                state.selectedZoneId = zoneEl.dataset.zoneId;
                renderDamageMap();
                return;
            }
            const repairEl = e.target.closest("[data-log-repair-machine]");
            if (repairEl) {
                goToLogMaintenance(repairEl.dataset.logRepairMachine);
                const desc = $("#maintenance-form textarea[name='description']");
                if (desc && repairEl.dataset.logRepairDesc) {
                    desc.value = repairEl.dataset.logRepairDesc;
                    desc.focus();
                }
                return;
            }
            const logMaintEl = e.target.closest("[data-log-maint]");
            if (logMaintEl) {
                goToLogMaintenance(logMaintEl.dataset.logMaint);
                return;
            }
            const toggleEl = e.target.closest("[data-toggle-status]");
            if (toggleEl) {
                handleToggleMachineStatus(toggleEl.dataset.toggleStatus, toggleEl.dataset.nextStatus);
                return;
            }
            const delEl = e.target.closest("[data-delete-machine]");
            if (delEl) {
                handleDeleteMachine(delEl.dataset.deleteMachine);
                return;
            }
            const resEl = e.target.closest("[data-resolve-alert]");
            if (resEl) {
                handleResolveAlert(resEl.dataset.resolveAlert);
                return;
            }
            const reopenEl = e.target.closest("[data-reopen-alert]");
            if (reopenEl) {
                handleReopenAlert(reopenEl.dataset.reopenAlert);
                return;
            }
            const delAlertEl = e.target.closest("[data-delete-alert]");
            if (delAlertEl) {
                handleDeleteAlert(delAlertEl.dataset.deleteAlert);
                return;
            }
            const delMaintEl = e.target.closest("[data-delete-maint]");
            if (delMaintEl) {
                handleDeleteMaintenance(delMaintEl.dataset.deleteMaint);
                return;
            }
            const closeModalEl = e.target.closest("[data-close-modal]");
            if (closeModalEl) {
                closeModal(closeModalEl.dataset.closeModal);
            }
        });

        // Keyboard support for clickable stat cards
        document.addEventListener("keydown", e => {
            if (e.key === "Escape") {
                const openModals = $$(".modal:not(.hidden)");
                if (openModals.length) {
                    closeModal(openModals[openModals.length - 1].id);
                } else {
                    setSidebarOpen(false);
                }
            } else if ((e.key === "Enter" || e.key === " ") && e.target.matches('.stat[role="button"][data-goto]')) {
                e.preventDefault();
                showPage(e.target.dataset.goto);
            }
        });

        // Confirm modal OK button
        $("#confirm-ok-btn")?.addEventListener("click", () => {
            const fn = state.confirmResolver;
            state.confirmResolver = null;
            closeModal("confirm-modal");
            if (fn) fn(true);
        });

        // History modal -> run new prediction
        $("#history-run-pred-btn")?.addEventListener("click", () => {
            const mid = state.historyMachineId;
            closeModal("history-modal");
            goToPredict(mid);
        });

        // Dashboard filters & export
        $("#dash-search")?.addEventListener("input", e => {
            state.dashSearch = e.target.value;
            renderDashboard();
        });
        $("#dash-risk-filter")?.addEventListener("click", e => {
            const tab = e.target.closest(".pill-tab");
            if (!tab) return;
            state.dashRiskFilter = tab.dataset.level;
            $$("#dash-risk-filter .pill-tab").forEach(t => t.classList.toggle("active", t === tab));
            renderDashboard();
        });
        $("#export-latest-btn")?.addEventListener("click", () => {
            exportCsv(
                "latest_assessments.csv",
                ["Machine", "Risk Score (%)", "Risk Level", "Explanation", "Predicted At"],
                getFilteredLatest().map(x => [x.machine_name, x.risk_score, x.risk_level, x.explanation, x.predicted_at])
            );
        });

        // Machines form, filters & export
        $("#machine-form")?.addEventListener("submit", async e => {
            e.preventDefault();
            const form = e.target;
            const raw = Object.fromEntries(new FormData(form));
            const payload = {
                name: (raw.name || "").trim(),
                machine_type: (raw.machine_type || "").trim(),
                location: (raw.location || "").trim(),
            };
            if (!payload.name || !payload.machine_type || !payload.location) {
                toast("Please fill in machine name, type, and location.", "warning");
                return;
            }
            const btn = $("#add-machine-btn");
            setButtonLoading(btn, true, "Adding…");
            try {
                await api("/api/machines", { method: "POST", body: JSON.stringify(payload) });
                form.reset();
                toast(`Machine "${payload.name}" added.`, "success");
                await Promise.all([loadMachines(), loadSummary()]);
            } catch (err) {
                toast(err.message, "error");
            } finally {
                setButtonLoading(btn, false);
            }
        });

        $("#machines-search")?.addEventListener("input", e => {
            state.machinesSearch = e.target.value;
            renderMachines();
        });
        $("#machines-status-filter")?.addEventListener("change", e => {
            state.machinesStatus = e.target.value;
            renderMachines();
        });
        $("#export-machines-btn")?.addEventListener("click", () => {
            const latestMap = new Map(state.summary.latest.map(l => [l.machine_id, l]));
            exportCsv(
                "machines.csv",
                ["ID", "Name", "Type", "Location", "Status", "Latest Risk (%)", "Latest Risk Level", "Created At"],
                getFilteredMachines().map(m => {
                    const l = latestMap.get(m.id);
                    return [m.id, m.name, m.machine_type, m.location, m.status, l?.risk_score ?? "", l?.risk_level ?? "", m.created_at];
                })
            );
        });

        // Prediction synced sliders + inputs
        $$("[data-sync]").forEach(input => {
            input.addEventListener("input", () => {
                const target = $("#" + input.dataset.sync);
                if (target && input.value !== "") {
                    target.value = input.value;
                }
            });
        });

        // Prediction presets
        $$("[data-preset]").forEach(btn => {
            btn.addEventListener("click", () => {
                const vals = PRESETS[btn.dataset.preset];
                if (!vals) return;
                const map = {
                    temperature: ["in-temp", "sl-temp"],
                    vibration: ["in-vib", "sl-vib"],
                    pressure: ["in-pres", "sl-pres"],
                    rpm: ["in-rpm", "sl-rpm"],
                    operating_hours: ["in-hours", "sl-hours"],
                };
                Object.entries(map).forEach(([key, ids]) => {
                    ids.forEach(id => {
                        const el = $("#" + id);
                        if (el) el.value = vals[key];
                    });
                });
                toast(`Applied "${btn.textContent.trim()}" sensor preset.`, "info", 1800);
            });
        });

        $("#prediction-machine")?.addEventListener("change", loadSelectedPredictionTrend);
        $("#open-selected-history-btn")?.addEventListener("click", () => {
            const mid = $("#prediction-machine")?.value;
            if (mid) openHistoryModal(mid);
        });

        $("#prediction-form")?.addEventListener("submit", async e => {
            e.preventDefault();
            const raw = Object.fromEntries(new FormData(e.target));
            if (!raw.machine_id) {
                toast("Please register and select a machine first.", "warning");
                return;
            }
            const nums = ["temperature", "vibration", "pressure", "rpm", "operating_hours"];
            const payload = { machine_id: Number(raw.machine_id) };
            for (const key of nums) {
                const val = Number(raw[key]);
                if (raw[key] === "" || Number.isNaN(val) || val < 0) {
                    toast(`Please enter a valid non-negative value for ${key.replace("_", " ")}.`, "warning");
                    return;
                }
                payload[key] = val;
            }

            const btn = $("#predict-submit-btn");
            setButtonLoading(btn, true, "Analysing…");
            try {
                const result = await api("/api/predict", { method: "POST", body: JSON.stringify(payload) });
                const machine = state.machines.find(m => m.id === payload.machine_id);
                renderPredictionResult(result, payload.machine_id, machine ? machine.name : `Machine #${payload.machine_id}`);
                toast(`Assessment complete: ${result.risk_level} risk (${result.risk_score}%).`,
                    result.risk_level === "High" ? "warning" : "success");
                await Promise.all([loadSummary(), loadAlerts(), loadSelectedPredictionTrend()]);
                markSynced();
            } catch (err) {
                toast(err.message, "error");
            } finally {
                setButtonLoading(btn, false);
            }
        });

        // Alerts filters, resolve all & export
        $("#alerts-status-tabs")?.addEventListener("click", e => {
            const tab = e.target.closest(".pill-tab");
            if (!tab) return;
            state.alertsStatus = tab.dataset.status;
            $$("#alerts-status-tabs .pill-tab").forEach(t => t.classList.toggle("active", t === tab));
            renderAlerts();
        });
        $("#alerts-risk-filter")?.addEventListener("change", e => {
            state.alertsRisk = e.target.value;
            renderAlerts();
        });
        $("#alerts-search")?.addEventListener("input", e => {
            state.alertsSearch = e.target.value;
            renderAlerts();
        });
        $("#resolve-all-btn")?.addEventListener("click", handleResolveAllAlerts);
        $("#export-alerts-btn")?.addEventListener("click", () => {
            exportCsv(
                "alerts.csv",
                ["ID", "Machine", "Severity", "Message", "Status", "Created At"],
                getFilteredAlerts().map(a => [a.id, a.machine_name, a.risk_level, a.message, a.status, a.created_at])
            );
        });

        // Maintenance form, filters & export
        $("#maintenance-form")?.addEventListener("submit", async e => {
            e.preventDefault();
            const form = e.target;
            const raw = Object.fromEntries(new FormData(form));
            const payload = {
                machine_id: Number(raw.machine_id),
                service_date: raw.service_date,
                technician: (raw.technician || "").trim(),
                cost: raw.cost === "" ? 0 : Number(raw.cost),
                description: (raw.description || "").trim(),
            };
            if (!payload.machine_id || !payload.service_date || !payload.technician || !payload.description) {
                toast("Please complete all required maintenance fields.", "warning");
                return;
            }
            if (Number.isNaN(payload.cost) || payload.cost < 0) {
                toast("Maintenance cost must be zero or greater.", "warning");
                return;
            }

            const btn = $("#save-maintenance-btn");
            setButtonLoading(btn, true, "Saving…");
            try {
                await api("/api/maintenance", { method: "POST", body: JSON.stringify(payload) });
                form.reset();
                const dateEl = $("#maintenance-date");
                if (dateEl) dateEl.value = todayIso();
                toast("Maintenance record saved.", "success");
                await loadMaintenance();
                markSynced();
            } catch (err) {
                toast(err.message, "error");
            } finally {
                setButtonLoading(btn, false);
            }
        });

        $("#maint-machine-filter")?.addEventListener("change", e => {
            state.maintMachine = e.target.value;
            renderMaintenance();
        });
        $("#maint-search")?.addEventListener("input", e => {
            state.maintSearch = e.target.value;
            renderMaintenance();
        });
        $("#export-maint-btn")?.addEventListener("click", () => {
            exportCsv(
                "maintenance_logs.csv",
                ["ID", "Machine", "Service Date", "Description", "Technician", "Cost (INR)"],
                getFilteredMaintenance().map(x => [x.id, x.machine_name, x.service_date, x.description, x.technician, Number(x.cost).toFixed(2)])
            );
        });

        // Hash routing support
        window.addEventListener("hashchange", () => {
            const target = window.location.hash.replace("#", "");
            if (PAGE_META[target] && target !== state.currentPage) {
                showPage(target, { updateHash: false });
            }
        });
    }

    // ==================== INIT ====================
    function init() {
        const dateEl = $("#maintenance-date");
        if (dateEl && !dateEl.value) dateEl.value = todayIso();

        bindEvents();

        const initialHash = window.location.hash.replace("#", "");
        if (PAGE_META[initialHash]) {
            showPage(initialHash, { updateHash: false });
        }

        refreshAll();
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", init);
    } else {
        init();
    }
})();
