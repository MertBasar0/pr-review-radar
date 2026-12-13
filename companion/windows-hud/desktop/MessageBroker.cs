using System;
using System.Collections.Generic;
using System.Text.Json;
using System.Threading.Tasks;

namespace PrReviewRadar.OdakSahnesi;

/// <summary>
/// Option C Security Boundary: Allowlisted typed message broker between WebView2 (`https://hud.local/`)
/// and the Node.js `OdakSahnesiSidecar`. The web scene never accesses Node, `gh`, `git`, or filesystem APIs.
/// </summary>
internal sealed class MessageBroker
{
    public const string TrustedSceneOriginPrefix = "https://hud.local/";

    private static readonly HashSet<string> AllowedSceneMessageTypes = new(StringComparer.Ordinal)
    {
        "scene.ready",
        "cases.refresh",
        "cases.select",
        "intent.dispatch",
        "window.setLayoutMode",
        "window.setTheme",
        "window.setTopmost",
        "window.minimizeToTray",
        "clipboard.writeText",
        "surface.analyze",
        "surface.startIssue",
    };

    private static readonly HashSet<string> AllowedActionIds = new(StringComparer.Ordinal)
    {
        "claim_and_start_local",
        "start_robo_work",
        "stand_down_duplicate",
        "send_free_turn_message",
        "resolve_guided_decision",
        "consult_peer_agent",
        "inject_consult_note",
        "transfer_ownership",
        "resume_paused_owner",
        "renew_session_budget",
        "repair_worktree_and_verify",
        "attach_and_reconcile_turn",
        "retry_held_desktop_turn",
        "run_independent_verification",
        "request_check_fix_from_owner",
        "narrow_candidate_scope",
        "collect_external_proof",
        "publish_new_pr",
        "push_pr_update",
        "prepare_ci_approval_request",
        "resolve_conflict_with_owner",
        "address_review_feedback",
        "approve_publications",
        "archive_and_clean",
        "inspect_reviewed_pr_updates",
        "draft_reviewer_verdict",
        "dismiss_reviewed_pr",
    };

    private readonly SidecarSupervisor _sidecar;
    private readonly Action<string> _postJsonToScene;
    private readonly Action<string> _setLayoutMode;
    private readonly Action<string> _setTheme;
    private readonly Action<bool> _setTopmost;
    private readonly Action _minimizeToTray;
    private readonly Action<string> _writeClipboard;
    private readonly Func<(string LayoutMode, double WidthDip, bool Topmost, bool HighContrast)> _readWindowMetrics;
    private readonly Action<int> _onYourTurnCountUpdated;

    private string? _selectedCaseKey;
    private bool _includeArchived;

    public MessageBroker(
        SidecarSupervisor sidecar,
        Action<string> postJsonToScene,
        Action<string> setLayoutMode,
        Action<string> setTheme,
        Action<bool> setTopmost,
        Action minimizeToTray,
        Action<string> writeClipboard,
        Func<(string LayoutMode, double WidthDip, bool Topmost, bool HighContrast)> readWindowMetrics,
        Action<int> onYourTurnCountUpdated)
    {
        _sidecar = sidecar;
        _postJsonToScene = postJsonToScene;
        _setLayoutMode = setLayoutMode;
        _setTheme = setTheme;
        _setTopmost = setTopmost;
        _minimizeToTray = minimizeToTray;
        _writeClipboard = writeClipboard;
        _readWindowMetrics = readWindowMetrics;
        _onYourTurnCountUpdated = onYourTurnCountUpdated;
    }

    public async Task HandleWebMessageAsync(string sourceUri, string rawJson)
    {
        if (string.IsNullOrWhiteSpace(sourceUri) ||
            !sourceUri.StartsWith(TrustedSceneOriginPrefix, StringComparison.OrdinalIgnoreCase))
        {
            PostIntentError("UNTRUSTED_ORIGIN", "Message rejected: untrusted WebView2 origin.");
            return;
        }

        using JsonDocument doc = JsonDocument.Parse(rawJson);
        JsonElement root = doc.RootElement;
        if (!root.TryGetProperty("type", out JsonElement typeEl) || typeEl.ValueKind != JsonValueKind.String)
        {
            PostIntentError("INVALID_ENVELOPE", "Message rejected: missing string 'type'.");
            return;
        }

        string msgType = typeEl.GetString() ?? string.Empty;
        if (!AllowedSceneMessageTypes.Contains(msgType))
        {
            PostIntentError("MESSAGE_NOT_ALLOWLISTED", $"Scene message '{msgType}' is not allowlisted.");
            return;
        }

        switch (msgType)
        {
            case "scene.ready":
                if (root.TryGetProperty("includeArchived", out JsonElement readyIncEl) &&
                    (readyIncEl.ValueKind == JsonValueKind.True || readyIncEl.ValueKind == JsonValueKind.False))
                {
                    _includeArchived = readyIncEl.GetBoolean();
                }
                await BroadcastFullStateAsync(resync: false).ConfigureAwait(false);
                break;

            case "cases.refresh":
                if (root.TryGetProperty("includeArchived", out JsonElement incEl) &&
                    (incEl.ValueKind == JsonValueKind.True || incEl.ValueKind == JsonValueKind.False))
                {
                    _includeArchived = incEl.GetBoolean();
                }
                await BroadcastFullStateAsync(resync: true).ConfigureAwait(false);
                break;

            case "cases.select":
                if (root.TryGetProperty("caseKey", out JsonElement ckEl) && ckEl.ValueKind == JsonValueKind.String)
                {
                    _selectedCaseKey = ckEl.GetString();
                }
                break;

            case "window.setLayoutMode":
                if (root.TryGetProperty("mode", out JsonElement modeEl) && modeEl.ValueKind == JsonValueKind.String)
                {
                    _setLayoutMode(modeEl.GetString() ?? "toggle");
                }
                break;

            case "window.setTheme":
                if (root.TryGetProperty("theme", out JsonElement themeEl) && themeEl.ValueKind == JsonValueKind.String)
                {
                    _setTheme(themeEl.GetString() ?? "obsidian");
                }
                break;

            case "window.setTopmost":
                if (root.TryGetProperty("topmost", out JsonElement topEl) &&
                    (topEl.ValueKind == JsonValueKind.True || topEl.ValueKind == JsonValueKind.False))
                {
                    _setTopmost(topEl.GetBoolean());
                }
                break;

            case "window.minimizeToTray":
                _minimizeToTray();
                break;

            case "clipboard.writeText":
                if (root.TryGetProperty("text", out JsonElement txtEl) && txtEl.ValueKind == JsonValueKind.String)
                {
                    string text = txtEl.GetString() ?? string.Empty;
                    if (text.Length <= 32_768)
                    {
                        _writeClipboard(text);
                    }
                }
                break;

            case "intent.dispatch":
                await HandleIntentDispatchAsync(root).ConfigureAwait(false);
                break;

            case "surface.analyze":
                await HandleSurfaceAnalyzeAsync(root).ConfigureAwait(false);
                break;

            case "surface.startIssue":
                await HandleSurfaceStartIssueAsync(root).ConfigureAwait(false);
                break;
        }
    }

    public async Task BroadcastFullStateAsync(string? lastError = null, bool resync = false)
    {
        try
        {
            using JsonDocument rpcDoc = await _sidecar
                .CallAsync("cases.list", new { includeArchived = _includeArchived, resync })
                .ConfigureAwait(false);

            if (rpcDoc.RootElement.TryGetProperty("error", out JsonElement errEl))
            {
                string errMsg = errEl.TryGetProperty("message", out JsonElement m) ? (m.GetString() ?? "Sidecar error") : "Sidecar error";
                PostIntentError("SIDECAR_LIST_ERROR", errMsg);
                return;
            }

            JsonElement resultEl = rpcDoc.RootElement.GetProperty("result");
            JsonElement casesArray = resultEl.GetProperty("cases");
            JsonElement agentTargetsEl = resultEl.TryGetProperty("agentTargets", out JsonElement at) ? at : default;
            JsonElement discoveryEl = resultEl.TryGetProperty("discovery", out JsonElement ds) ? ds : default;
            int yourTurn = 0;
            if (casesArray.ValueKind == JsonValueKind.Array)
            {
                foreach (JsonElement item in casesArray.EnumerateArray())
                {
                    if (item.TryGetProperty("urgency", out JsonElement u) &&
                        string.Equals(u.GetString(), "your_turn", StringComparison.Ordinal))
                    {
                        yourTurn++;
                    }
                }
            }
            _onYourTurnCountUpdated(yourTurn);

            var metrics = _readWindowMetrics();
            string envelope = JsonSerializer.Serialize(new
            {
                type = "host.state",
                payload = new
                {
                    cases = casesArray,
                    agentTargets = agentTargetsEl.ValueKind == JsonValueKind.Undefined ? (object?)null : agentTargetsEl,
                    discovery = discoveryEl.ValueKind == JsonValueKind.Undefined ? (object?)null : discoveryEl,
                    selectedCaseKey = _selectedCaseKey,
                    layoutMode = metrics.LayoutMode,
                    windowWidthDip = metrics.WidthDip,
                    topmost = metrics.Topmost,
                    highContrast = metrics.HighContrast,
                    sidecarHealthy = _sidecar.IsHealthy,
                    includeArchived = _includeArchived,
                    lastError,
                },
            });
            _postJsonToScene(envelope);
        }
        catch (Exception ex)
        {
            PostIntentError("SIDECAR_UNAVAILABLE", ex.Message);
        }
    }

    public void BroadcastWindowMetrics()
    {
        var metrics = _readWindowMetrics();
        string envelope = JsonSerializer.Serialize(new
        {
            type = "host.windowMetrics",
            payload = new
            {
                layoutMode = metrics.LayoutMode,
                windowWidthDip = metrics.WidthDip,
                topmost = metrics.Topmost,
                highContrast = metrics.HighContrast,
            },
        });
        _postJsonToScene(envelope);
    }

    private async Task HandleIntentDispatchAsync(JsonElement root)
    {
        if (!root.TryGetProperty("intent", out JsonElement intentEl) || intentEl.ValueKind != JsonValueKind.Object)
        {
            PostIntentError("INVALID_INTENT", "Missing 'intent' object.");
            return;
        }

        if (!intentEl.TryGetProperty("actionId", out JsonElement actEl) || actEl.ValueKind != JsonValueKind.String)
        {
            PostIntentError("INVALID_ACTION_ID", "Missing 'actionId'.");
            return;
        }

        string actionId = actEl.GetString() ?? string.Empty;
        if (!AllowedActionIds.Contains(actionId))
        {
            PostIntentError("DISALLOWED_ACTION", $"Action '{actionId}' is not allowlisted by the window broker.");
            return;
        }

        try
        {
            using JsonDocument rpcDoc = await _sidecar
                .CallAsync("intent.dispatch", new { intent = intentEl })
                .ConfigureAwait(false);

            if (rpcDoc.RootElement.TryGetProperty("error", out JsonElement errEl))
            {
                string msg = errEl.TryGetProperty("message", out JsonElement m) ? (m.GetString() ?? "Intent failed.") : "Intent failed.";
                string code = "SIDECAR_ERROR";
                if (errEl.TryGetProperty("data", out JsonElement d) &&
                    d.TryGetProperty("errorCode", out JsonElement ec) &&
                    ec.ValueKind == JsonValueKind.String)
                {
                    code = ec.GetString() ?? code;
                }
                PostIntentError(code, msg);
                return;
            }

            JsonElement result = rpcDoc.RootElement.GetProperty("result");
            JsonElement receipt = result.GetProperty("receipt");
            if (receipt.TryGetProperty("clipboardText", out JsonElement clipEl) &&
                clipEl.ValueKind == JsonValueKind.String)
            {
                string clipText = clipEl.GetString() ?? string.Empty;
                if (!string.IsNullOrEmpty(clipText) && clipText.Length <= 32_768)
                {
                    _writeClipboard(clipText);
                }
            }
            JsonElement updatedCase = result.TryGetProperty("case", out JsonElement c) ? c : default;
            bool replay = result.TryGetProperty("idempotentReplay", out JsonElement r) && r.ValueKind == JsonValueKind.True;

            string resultMsg = JsonSerializer.Serialize(new
            {
                type = "host.intentResult",
                payload = new
                {
                    ok = true,
                    receipt,
                    updatedCase = updatedCase.ValueKind == JsonValueKind.Undefined ? (object?)null : updatedCase,
                    idempotentReplay = replay,
                },
            });
            // Single deterministic VDOM patch: do NOT send a duplicate BroadcastFullStateAsync() right after!
            _postJsonToScene(resultMsg);
        }
        catch (Exception ex)
        {
            PostIntentError("BROKER_DISPATCH_ERROR", ex.Message);
        }
    }

    private async Task HandleSurfaceAnalyzeAsync(JsonElement root)
    {
        string topic = root.TryGetProperty("topic", out JsonElement tEl) && tEl.ValueKind == JsonValueKind.String
            ? (tEl.GetString() ?? string.Empty)
            : string.Empty;
        string agent = root.TryGetProperty("agent", out JsonElement aEl) && aEl.ValueKind == JsonValueKind.String
            ? (aEl.GetString() ?? "auto")
            : "auto";

        try
        {
            using JsonDocument rpcDoc = await _sidecar
                .CallAsync("surface.analyze", new { topic, agent })
                .ConfigureAwait(false);

            if (rpcDoc.RootElement.TryGetProperty("error", out JsonElement errEl))
            {
                string msg = errEl.TryGetProperty("message", out JsonElement m) ? (m.GetString() ?? "Analiz başlatılamadı.") : "Analiz başlatılamadı.";
                PostIntentError("SURFACE_ANALYZE_ERROR", msg);
                return;
            }

            await BroadcastFullStateAsync(resync: false).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            PostIntentError("SURFACE_ANALYZE_EXCEPTION", ex.Message);
        }
    }

    private async Task HandleSurfaceStartIssueAsync(JsonElement root)
    {
        try
        {
            string repo = root.TryGetProperty("repo", out JsonElement rEl) && rEl.ValueKind == JsonValueKind.String
                ? (rEl.GetString() ?? "openclaw/openclaw")
                : "openclaw/openclaw";
            int issueNumber = root.TryGetProperty("issueNumber", out JsonElement nEl) && nEl.TryGetInt32(out int parsedNum)
                ? parsedNum
                : 0;
            string title = root.TryGetProperty("title", out JsonElement ttEl) && ttEl.ValueKind == JsonValueKind.String
                ? (ttEl.GetString() ?? $"#{issueNumber}")
                : $"#{issueNumber}";
            string? url = root.TryGetProperty("url", out JsonElement uEl) && uEl.ValueKind == JsonValueKind.String
                ? uEl.GetString()
                : null;
            string targetAgentId = root.TryGetProperty("targetAgentId", out JsonElement agEl) && agEl.ValueKind == JsonValueKind.String
                ? (agEl.GetString() ?? string.Empty)
                : string.Empty;
            bool postClaimComment = root.TryGetProperty("postClaimComment", out JsonElement clEl) &&
                clEl.ValueKind == JsonValueKind.True;
            string? messageText = root.TryGetProperty("messageText", out JsonElement mEl) && mEl.ValueKind == JsonValueKind.String
                ? mEl.GetString()
                : null;
            string intentId = root.TryGetProperty("intentId", out JsonElement idEl) && idEl.ValueKind == JsonValueKind.String
                ? (idEl.GetString() ?? $"surf_{Guid.NewGuid():N}")
                : $"surf_{Guid.NewGuid():N}";

            using JsonDocument rpcDoc = await _sidecar
                .CallAsync("surface.startIssue", new
                {
                    repo,
                    issueNumber,
                    title,
                    url,
                    targetAgentId,
                    postClaimComment,
                    messageText,
                    intentId,
                })
                .ConfigureAwait(false);

            if (rpcDoc.RootElement.TryGetProperty("error", out JsonElement errEl))
            {
                string msg = errEl.TryGetProperty("message", out JsonElement m) ? (m.GetString() ?? "Issue başlatılamadı.") : "Issue başlatılamadı.";
                PostIntentError("SURFACE_START_ERROR", msg);
                return;
            }

            JsonElement result = rpcDoc.RootElement.GetProperty("result");
            JsonElement receipt = result.GetProperty("receipt");
            if (receipt.TryGetProperty("clipboardText", out JsonElement clipEl) &&
                clipEl.ValueKind == JsonValueKind.String)
            {
                string clipText = clipEl.GetString() ?? string.Empty;
                if (!string.IsNullOrEmpty(clipText) && clipText.Length <= 32_768)
                {
                    _writeClipboard(clipText);
                }
            }
            if (receipt.TryGetProperty("caseKey", out JsonElement ckEl) && ckEl.ValueKind == JsonValueKind.String)
            {
                _selectedCaseKey = ckEl.GetString();
            }

            await BroadcastFullStateAsync(resync: false).ConfigureAwait(false);
            string resultMsg = JsonSerializer.Serialize(new
            {
                type = "host.intentResult",
                payload = new
                {
                    ok = true,
                    receipt,
                    updatedCase = result.TryGetProperty("case", out JsonElement c) ? c : (object?)null,
                    idempotentReplay = false,
                },
            });
            _postJsonToScene(resultMsg);
        }
        catch (Exception ex)
        {
            PostIntentError("SURFACE_START_EXCEPTION", ex.Message);
        }
    }

    private void PostIntentError(string errorCode, string message)
    {
        string errJson = JsonSerializer.Serialize(new
        {
            type = "host.intentResult",
            payload = new
            {
                ok = false,
                errorCode,
                error = message,
            },
        });
        _postJsonToScene(errJson);
    }
}
