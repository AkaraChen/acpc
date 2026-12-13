//! ACP session config options presented as Codex models, efforts, and speed tiers.
//!
//! session-config-options.mdx: a `select` option with `category: "model"`
//! is the model selector; `thought_level` maps onto reasoning effort;
//! `speed` (boolean or select) maps onto Codex `service_tiers`. When an
//! agent exposes no model option, one synthetic entry stands for "the
//! agent's own default" so the TUI always has a non-empty catalog.

use std::collections::BTreeSet;

use acp_client::schema as acp;
use codex_app_server_protocol::Model;
use codex_app_server_protocol::ModelServiceTier;
use codex_protocol::openai_models::ReasoningEffort;

use crate::records;
use crate::records::ModelEntry;

/// Model id reported when the agent exposes no model selector.
pub(crate) const AGENT_DEFAULT_MODEL: &str = "agent-default";
/// Codex TUI fast tier identifier and display label.
const FAST_TIER_ID: &str = "fast";
const FAST_TIER_NAME: &str = "Fast";
const ULTRAFAST_TIER_ID: &str = "ultrafast";
const ULTRAFAST_TIER_NAME: &str = "Ultrafast";

pub(crate) fn is_speed_category(category: &acp::SessionConfigOptionCategory) -> bool {
    match category {
        acp::SessionConfigOptionCategory::Other(other) => other == "speed",
        acp::SessionConfigOptionCategory::Mode
        | acp::SessionConfigOptionCategory::Model
        | acp::SessionConfigOptionCategory::ModelConfig
        | acp::SessionConfigOptionCategory::ThoughtLevel => false,
        other => serde_json::to_value(other)
            .ok()
            .is_some_and(|value| value.as_str() == Some("speed")),
    }
}

pub(crate) fn option_by_category<'a>(
    options: &'a [acp::SessionConfigOption],
    category: &acp::SessionConfigOptionCategory,
) -> Option<&'a acp::SessionConfigOption> {
    options.iter().find(|option| {
        option.category.as_ref() == Some(category)
            && matches!(option.kind, acp::SessionConfigKind::Select(_))
    })
}

pub(crate) fn speed_option(
    options: &[acp::SessionConfigOption],
) -> Option<&acp::SessionConfigOption> {
    options.iter().find(|option| {
        option.category.as_ref().is_some_and(is_speed_category)
            && match &option.kind {
                acp::SessionConfigKind::Boolean(_) => true,
                acp::SessionConfigKind::Select(_) => select_values(option).len() >= 2,
                _ => false,
            }
    })
}

pub(crate) fn select_values(
    option: &acp::SessionConfigOption,
) -> Vec<&acp::SessionConfigSelectOption> {
    match &option.kind {
        acp::SessionConfigKind::Select(select) => match &select.options {
            acp::SessionConfigSelectOptions::Ungrouped(options) => options.iter().collect(),
            acp::SessionConfigSelectOptions::Grouped(groups) => groups
                .iter()
                .flat_map(|group| group.options.iter())
                .collect(),
            _ => Vec::new(),
        },
        _ => Vec::new(),
    }
}

pub(crate) fn current_value(option: &acp::SessionConfigOption) -> Option<String> {
    match &option.kind {
        acp::SessionConfigKind::Select(select) => Some(select.current_value.to_string()),
        _ => None,
    }
}

/// The model id the TUI should show as current.
pub(crate) fn current_model(options: &[acp::SessionConfigOption]) -> String {
    option_by_category(options, &acp::SessionConfigOptionCategory::Model)
        .and_then(current_value)
        .unwrap_or_else(|| AGENT_DEFAULT_MODEL.to_string())
}

/// Map an ACP thought-level value onto Codex's effort enum. Unknown values
/// survive as `Custom` so they round-trip back to the agent unchanged.
pub(crate) fn effort_from_value(value: &str) -> ReasoningEffort {
    match value.to_ascii_lowercase().as_str() {
        "none" | "off" => ReasoningEffort::None,
        "minimal" => ReasoningEffort::Minimal,
        "low" => ReasoningEffort::Low,
        "medium" => ReasoningEffort::Medium,
        "high" => ReasoningEffort::High,
        "xhigh" | "x-high" | "extra-high" => ReasoningEffort::XHigh,
        "max" => ReasoningEffort::Max,
        _ => ReasoningEffort::Custom(value.to_string()),
    }
}

/// The ACP thought-level value for a Codex effort, if the agent offers it.
pub(crate) fn effort_value(
    options: &[acp::SessionConfigOption],
    effort: &ReasoningEffort,
) -> Option<(acp::SessionConfigId, String)> {
    let option = option_by_category(options, &acp::SessionConfigOptionCategory::ThoughtLevel)?;
    select_values(option)
        .into_iter()
        .find(|value| &effort_from_value(&value.value.to_string()) == effort)
        .map(|value| (option.id.clone(), value.value.to_string()))
}

pub(crate) fn current_effort(options: &[acp::SessionConfigOption]) -> Option<ReasoningEffort> {
    option_by_category(options, &acp::SessionConfigOptionCategory::ThoughtLevel)
        .and_then(current_value)
        .map(|value| effort_from_value(&value))
}

fn efforts(options: &[acp::SessionConfigOption]) -> Vec<(ReasoningEffort, String)> {
    option_by_category(options, &acp::SessionConfigOptionCategory::ThoughtLevel)
        .map(|option| {
            select_values(option)
                .into_iter()
                .map(|value| {
                    (
                        effort_from_value(&value.value.to_string()),
                        value
                            .description
                            .clone()
                            .unwrap_or_else(|| value.name.clone()),
                    )
                })
                .collect()
        })
        .unwrap_or_default()
}

struct MappedSpeedTier {
    tier: ModelServiceTier,
    value: acp::SessionConfigOptionValue,
}

struct MappedSpeed {
    config_id: acp::SessionConfigId,
    off_value: acp::SessionConfigOptionValue,
    current_raw: acp::SessionConfigOptionValue,
    current_tier_id: Option<String>,
    tiers: Vec<MappedSpeedTier>,
}

fn non_empty(text: Option<&str>) -> Option<String> {
    text.map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

fn normalized_speed_key(text: &str) -> String {
    text.split(|ch: char| ch.is_whitespace() || ch == '_' || ch == '-')
        .filter(|part| !part.is_empty())
        .map(str::to_ascii_lowercase)
        .collect::<Vec<_>>()
        .join("-")
}

fn is_valid_slash_token(text: &str) -> bool {
    !text.is_empty()
        && !text
            .chars()
            .any(|ch| ch.is_whitespace() || ch == '/' || ch.is_control())
}

fn join_slash_tokens(text: &str) -> Option<String> {
    let joined = text
        .split(|ch: char| ch.is_whitespace() || ch == '/' || ch.is_control())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    (!joined.is_empty()).then_some(joined)
}

fn single_token_display_name(raw_name: &str, raw_value: &str) -> String {
    let trimmed_name = raw_name.trim();
    if is_valid_slash_token(trimmed_name) {
        return trimmed_name.to_string();
    }
    let trimmed_value = raw_value.trim();
    let candidate = join_slash_tokens(trimmed_name)
        .or_else(|| is_valid_slash_token(trimmed_value).then(|| trimmed_value.to_string()))
        .or_else(|| join_slash_tokens(trimmed_value))
        .unwrap_or_else(|| "Tier".to_string());
    let mut chars = candidate.chars();
    match chars.next() {
        Some(first) => format!("{}{}", first.to_ascii_uppercase(), chars.as_str()),
        None => "Tier".to_string(),
    }
}

fn normalize_select_tier(item: &acp::SessionConfigSelectOption) -> (String, String) {
    let value_str = item.value.to_string();
    let value_key = normalized_speed_key(&value_str);
    let name_key = normalized_speed_key(&item.name);
    if matches!(value_key.as_str(), "fast" | "priority" | "fast-mode")
        || matches!(name_key.as_str(), "fast" | "priority" | "fast-mode")
    {
        return (FAST_TIER_ID.to_string(), FAST_TIER_NAME.to_string());
    }
    if matches!(
        value_key.as_str(),
        "ultrafast" | "ultra-fast" | "ultrafast-mode" | "ultra-fast-mode"
    ) || matches!(
        name_key.as_str(),
        "ultrafast" | "ultra-fast" | "ultrafast-mode" | "ultra-fast-mode"
    ) {
        return (
            ULTRAFAST_TIER_ID.to_string(),
            ULTRAFAST_TIER_NAME.to_string(),
        );
    }
    let name = single_token_display_name(&item.name, &value_str);
    let id = name.to_ascii_lowercase();
    (id, name)
}

fn unique_tier_identity(
    base_id: String,
    base_name: String,
    raw_value: &str,
    used_ids: &mut BTreeSet<String>,
    used_names: &mut BTreeSet<String>,
) -> (String, String) {
    if !used_ids.contains(&base_id) && !used_names.contains(&base_name.to_ascii_lowercase()) {
        used_ids.insert(base_id.clone());
        used_names.insert(base_name.to_ascii_lowercase());
        return (base_id, base_name);
    }
    let fallback_name = single_token_display_name(raw_value, raw_value);
    let fallback_id = fallback_name.to_ascii_lowercase();
    if !used_ids.contains(&fallback_id) && !used_names.contains(&fallback_name.to_ascii_lowercase())
    {
        used_ids.insert(fallback_id.clone());
        used_names.insert(fallback_name.to_ascii_lowercase());
        return (fallback_id, fallback_name);
    }
    for n in 2.. {
        let candidate_name = format!("{base_name}-{n}");
        let candidate_id = format!("{base_id}-{n}");
        if !used_ids.contains(&candidate_id)
            && !used_names.contains(&candidate_name.to_ascii_lowercase())
        {
            used_ids.insert(candidate_id.clone());
            used_names.insert(candidate_name.to_ascii_lowercase());
            return (candidate_id, candidate_name);
        }
    }
    unreachable!("unbounded range always yields an unused speed tier id")
}

fn mapped_speed(options: &[acp::SessionConfigOption]) -> Option<MappedSpeed> {
    let option = speed_option(options)?;
    match &option.kind {
        acp::SessionConfigKind::Boolean(boolean) => {
            let description =
                non_empty(option.description.as_deref()).unwrap_or_else(|| option.name.clone());
            let off_value = acp::SessionConfigOptionValue::boolean(false);
            let current_raw = acp::SessionConfigOptionValue::boolean(boolean.current_value);
            Some(MappedSpeed {
                config_id: option.id.clone(),
                off_value,
                current_raw,
                current_tier_id: boolean.current_value.then(|| FAST_TIER_ID.to_string()),
                tiers: vec![MappedSpeedTier {
                    tier: ModelServiceTier {
                        id: FAST_TIER_ID.to_string(),
                        name: FAST_TIER_NAME.to_string(),
                        description,
                    },
                    value: acp::SessionConfigOptionValue::boolean(true),
                }],
            })
        }
        acp::SessionConfigKind::Select(select) => {
            let values = select_values(option);
            let baseline = values.first()?;
            if values.len() < 2 {
                return None;
            }
            let off_raw = baseline.value.to_string();
            let off_value = acp::SessionConfigOptionValue::value_id(off_raw.clone());
            let current_raw_str = select.current_value.to_string();
            let current_raw = acp::SessionConfigOptionValue::value_id(current_raw_str.clone());
            let mut tiers = Vec::with_capacity(values.len() - 1);
            if values.len() == 2 {
                let item = values[1];
                let description = non_empty(item.description.as_deref())
                    .or_else(|| non_empty(option.description.as_deref()))
                    .unwrap_or_else(|| item.name.clone());
                tiers.push(MappedSpeedTier {
                    tier: ModelServiceTier {
                        id: FAST_TIER_ID.to_string(),
                        name: FAST_TIER_NAME.to_string(),
                        description,
                    },
                    value: acp::SessionConfigOptionValue::value_id(item.value.to_string()),
                });
            } else {
                let mut used_ids = BTreeSet::new();
                let mut used_names = BTreeSet::new();
                for item in &values[1..] {
                    let (base_id, base_name) = normalize_select_tier(item);
                    let raw_value = item.value.to_string();
                    let (id, name) = unique_tier_identity(
                        base_id,
                        base_name,
                        &raw_value,
                        &mut used_ids,
                        &mut used_names,
                    );
                    let description = non_empty(item.description.as_deref())
                        .or_else(|| {
                            non_empty(Some(item.name.as_str()))
                                .filter(|orig| !orig.eq_ignore_ascii_case(&name))
                        })
                        .or_else(|| non_empty(option.description.as_deref()))
                        .unwrap_or_else(|| item.name.clone());
                    tiers.push(MappedSpeedTier {
                        tier: ModelServiceTier {
                            id,
                            name,
                            description,
                        },
                        value: acp::SessionConfigOptionValue::value_id(raw_value),
                    });
                }
            }
            let current_tier_id = if current_raw_str == off_raw {
                None
            } else {
                tiers
                    .iter()
                    .find(|tier| tier.value == current_raw)
                    .map(|tier| tier.tier.id.clone())
            };
            Some(MappedSpeed {
                config_id: option.id.clone(),
                off_value,
                current_raw,
                current_tier_id,
                tiers,
            })
        }
        _ => None,
    }
}

pub(crate) fn service_tiers(options: &[acp::SessionConfigOption]) -> Vec<ModelServiceTier> {
    mapped_speed(options)
        .map(|mapped| mapped.tiers.into_iter().map(|entry| entry.tier).collect())
        .unwrap_or_default()
}

pub(crate) fn current_service_tier(options: &[acp::SessionConfigOption]) -> Option<String> {
    mapped_speed(options).and_then(|mapped| mapped.current_tier_id)
}

pub(crate) fn speed_command_names(options: &[acp::SessionConfigOption]) -> Vec<String> {
    service_tiers(options)
        .into_iter()
        .map(|tier| tier.name.to_ascii_lowercase())
        .collect()
}

/// The ACP `speed` config option id and target value for a Codex `service_tier`
/// request (`None` or `"default"` restores the baseline; `"fast"` / `"priority"`
/// / `"ultrafast"` selects the matching tier). Returns `None` when the session
/// has no `speed` option, the requested tier is unknown, or the option is
/// already at the target value.
pub(crate) fn speed_value(
    options: &[acp::SessionConfigOption],
    requested: Option<&str>,
) -> Option<(acp::SessionConfigId, acp::SessionConfigOptionValue)> {
    let mapped = mapped_speed(options)?;
    let target = match requested.map(str::trim) {
        None | Some("") | Some("default") => mapped.off_value,
        Some(tier_id) => {
            let entry = mapped.tiers.iter().find(|entry| {
                entry.tier.id.eq_ignore_ascii_case(tier_id)
                    || (tier_id.eq_ignore_ascii_case("priority") && entry.tier.id == FAST_TIER_ID)
                    || entry.value == acp::SessionConfigOptionValue::value_id(tier_id.to_string())
            })?;
            entry.value.clone()
        }
    };
    (mapped.current_raw != target).then_some((mapped.config_id, target))
}

/// Whether `before` and `after` differ in what `model/list` exposes (models,
/// supported efforts, or `serviceTiers`), ignoring which option is selected.
pub(crate) fn catalog_capabilities_changed(
    before: &[acp::SessionConfigOption],
    after: &[acp::SessionConfigOption],
) -> bool {
    let model_signature = |options: &[acp::SessionConfigOption]| {
        option_by_category(options, &acp::SessionConfigOptionCategory::Model).map(|option| {
            select_values(option)
                .into_iter()
                .map(|value| {
                    (
                        value.value.to_string(),
                        value.name.clone(),
                        value.description.clone(),
                    )
                })
                .collect::<Vec<_>>()
        })
    };
    model_signature(before) != model_signature(after)
        || efforts(before) != efforts(after)
        || service_tiers(before) != service_tiers(after)
}

/// The `model/list` catalog for a session's config options.
pub(crate) fn catalog(
    options: &[acp::SessionConfigOption],
    agent_name: &str,
    image_input: bool,
) -> Vec<Model> {
    let efforts = efforts(options);
    let default_effort = current_effort(options);
    let service_tiers = service_tiers(options);
    match option_by_category(options, &acp::SessionConfigOptionCategory::Model) {
        Some(option) => {
            let current = current_value(option);
            select_values(option)
                .into_iter()
                .map(|value| {
                    let id = value.value.to_string();
                    records::model(ModelEntry {
                        is_default: current.as_deref() == Some(id.as_str()),
                        id: &id,
                        display_name: &value.name,
                        description: value.description.as_deref().unwrap_or(""),
                        efforts: efforts.clone(),
                        default_effort: default_effort.clone(),
                        service_tiers: service_tiers.clone(),
                        image_input,
                    })
                })
                .collect()
        }
        None => vec![records::model(ModelEntry {
            id: AGENT_DEFAULT_MODEL,
            display_name: agent_name,
            description: "The agent's configured model",
            is_default: true,
            efforts,
            default_effort,
            service_tiers,
            image_input,
        })],
    }
}

/// The config option and value that select `model`, if the agent offers it.
pub(crate) fn model_value(
    options: &[acp::SessionConfigOption],
    model: &str,
) -> Option<(acp::SessionConfigId, String)> {
    let option = option_by_category(options, &acp::SessionConfigOptionCategory::Model)?;
    select_values(option)
        .into_iter()
        .find(|value| value.value.to_string() == model)
        .map(|value| (option.id.clone(), value.value.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use pretty_assertions::assert_eq;

    fn select(
        id: &str,
        category: acp::SessionConfigOptionCategory,
        values: &[&str],
        current: &str,
    ) -> acp::SessionConfigOption {
        acp::SessionConfigOption::select(
            id.to_string(),
            id.to_string(),
            current.to_string(),
            values
                .iter()
                .map(|value| {
                    acp::SessionConfigSelectOption::new(value.to_string(), value.to_uppercase())
                })
                .collect::<Vec<_>>(),
        )
        .category(category)
    }

    #[test]
    fn catalog_lists_agent_models_with_efforts() {
        let options = vec![
            select(
                "model",
                acp::SessionConfigOptionCategory::Model,
                &["sonnet", "opus"],
                "opus",
            ),
            select(
                "effort",
                acp::SessionConfigOptionCategory::ThoughtLevel,
                &["low", "high", "ultra"],
                "high",
            ),
        ];
        let models = catalog(&options, "Claude", false);
        assert_eq!(
            models
                .iter()
                .map(|m| (m.id.clone(), m.is_default))
                .collect::<Vec<_>>(),
            vec![("sonnet".to_string(), false), ("opus".to_string(), true)]
        );
        assert_eq!(
            models[0]
                .supported_reasoning_efforts
                .iter()
                .map(|e| e.reasoning_effort.clone())
                .collect::<Vec<_>>(),
            vec![
                ReasoningEffort::Low,
                ReasoningEffort::High,
                ReasoningEffort::Custom("ultra".to_string())
            ]
        );
        assert_eq!(current_model(&options), "opus");
        assert_eq!(
            effort_value(&options, &ReasoningEffort::Custom("ultra".to_string())).map(|(_, v)| v),
            Some("ultra".to_string())
        );
    }

    #[test]
    fn catalog_without_model_option_has_one_default_entry() {
        let models = catalog(&[], "Agent", true);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, AGENT_DEFAULT_MODEL);
        assert!(models[0].is_default);
        assert!(models[0].service_tiers.is_empty());
    }

    #[test]
    fn boolean_speed_maps_to_fast_service_tier_and_preserves_fast_models() {
        let options = vec![
            acp::SessionConfigOption::select(
                "model",
                "Model",
                "opus",
                vec![
                    acp::SessionConfigSelectOption::new("opus", "Opus"),
                    acp::SessionConfigSelectOption::new(
                        "claude-sonnet-4-6-fast",
                        "Sonnet 4.6 (claude-sonnet-4-6-fast)",
                    ),
                ],
            )
            .category(acp::SessionConfigOptionCategory::Model),
            acp::SessionConfigOption::boolean("fast", "Fast mode", false)
                .description("Faster responses on supported models".to_string())
                .category(acp::SessionConfigOptionCategory::Other("speed".to_string())),
        ];
        let models = catalog(&options, "Claude", false);
        assert_eq!(
            models
                .iter()
                .map(|m| (m.id.as_str(), m.display_name.as_str()))
                .collect::<Vec<_>>(),
            vec![
                ("opus", "Opus"),
                (
                    "claude-sonnet-4-6-fast",
                    "Sonnet 4.6 (claude-sonnet-4-6-fast)"
                ),
            ]
        );
        let expected_tiers = vec![ModelServiceTier {
            id: "fast".to_string(),
            name: "Fast".to_string(),
            description: "Faster responses on supported models".to_string(),
        }];
        assert_eq!(models[0].service_tiers, expected_tiers);
        assert_eq!(models[1].service_tiers, expected_tiers);
        assert_eq!(current_service_tier(&options), None);
        assert_eq!(speed_command_names(&options), vec!["fast"]);

        // Off already -> turning off or setting "default" is an idempotent no-op.
        assert_eq!(speed_value(&options, None), None);
        assert_eq!(speed_value(&options, Some("default")), None);
        assert_eq!(speed_value(&options, Some("ultrafast")), None);

        // Enabling via "fast" or Codex's "priority" sets Boolean(true).
        assert_eq!(
            speed_value(&options, Some("fast")),
            Some((
                acp::SessionConfigId::new("fast"),
                acp::SessionConfigOptionValue::boolean(true),
            ))
        );
        assert_eq!(
            speed_value(&options, Some("priority")),
            Some((
                acp::SessionConfigId::new("fast"),
                acp::SessionConfigOptionValue::boolean(true),
            ))
        );

        let enabled = vec![
            options[0].clone(),
            acp::SessionConfigOption::boolean("fast", "Fast mode", true)
                .description("Faster responses on supported models".to_string())
                .category(acp::SessionConfigOptionCategory::Other("speed".to_string())),
        ];
        assert_eq!(current_service_tier(&enabled), Some("fast".to_string()));
        assert_eq!(speed_value(&enabled, Some("fast")), None);
        assert_eq!(
            speed_value(&enabled, Some("default")),
            Some((
                acp::SessionConfigId::new("fast"),
                acp::SessionConfigOptionValue::boolean(false),
            ))
        );
        assert_eq!(
            speed_value(&enabled, None),
            Some((
                acp::SessionConfigId::new("fast"),
                acp::SessionConfigOptionValue::boolean(false),
            ))
        );
    }

    #[test]
    fn two_option_select_speed_maps_index_zero_to_default_and_index_one_to_fast() {
        let off = vec![select(
            "fast",
            acp::SessionConfigOptionCategory::Other("speed".to_string()),
            &["off", "on"],
            "off",
        )];
        assert_eq!(
            service_tiers(&off),
            vec![ModelServiceTier {
                id: "fast".to_string(),
                name: "Fast".to_string(),
                description: "ON".to_string(),
            }]
        );
        assert_eq!(current_service_tier(&off), None);
        assert_eq!(speed_value(&off, Some("default")), None);
        assert_eq!(
            speed_value(&off, Some("fast")),
            Some((
                acp::SessionConfigId::new("fast"),
                acp::SessionConfigOptionValue::value_id("on"),
            ))
        );

        let on = vec![select(
            "fast",
            acp::SessionConfigOptionCategory::Other("speed".to_string()),
            &["off", "on"],
            "on",
        )];
        assert_eq!(current_service_tier(&on), Some("fast".to_string()));
        assert_eq!(
            speed_value(&on, Some("default")),
            Some((
                acp::SessionConfigId::new("fast"),
                acp::SessionConfigOptionValue::value_id("off"),
            ))
        );
    }

    #[test]
    fn multi_tier_select_speed_normalizes_fast_ultrafast_and_custom_single_tokens() {
        let option = acp::SessionConfigOption::select(
            "speed",
            "Inference Speed",
            "standard",
            vec![
                acp::SessionConfigSelectOption::new("standard", "Standard")
                    .description("Normal speed".to_string()),
                acp::SessionConfigSelectOption::new("priority_tier", "Priority")
                    .description("Priority queue".to_string()),
                acp::SessionConfigSelectOption::new("ultra_fast", "Ultra Fast")
                    .description("Maximum speed".to_string()),
                acp::SessionConfigSelectOption::new("turbo_mode", "Turbo Mode"),
            ],
        )
        .category(acp::SessionConfigOptionCategory::Other("speed".to_string()));

        // "priority_tier" maps via name "Priority" -> Fast, "ultra_fast" -> Ultrafast,
        // and "Turbo Mode" normalizes to single-token "Turbo-Mode".
        let options = vec![option];
        let tiers = service_tiers(&options);
        assert_eq!(
            tiers,
            vec![
                ModelServiceTier {
                    id: "fast".to_string(),
                    name: "Fast".to_string(),
                    description: "Priority queue".to_string(),
                },
                ModelServiceTier {
                    id: "ultrafast".to_string(),
                    name: "Ultrafast".to_string(),
                    description: "Maximum speed".to_string(),
                },
                ModelServiceTier {
                    id: "turbo-mode".to_string(),
                    name: "Turbo-Mode".to_string(),
                    description: "Turbo Mode".to_string(),
                },
            ]
        );
        assert_eq!(
            speed_command_names(&options),
            vec!["fast", "ultrafast", "turbo-mode"]
        );
        assert_eq!(current_service_tier(&options), None);
        assert_eq!(
            speed_value(&options, Some("ultrafast")),
            Some((
                acp::SessionConfigId::new("speed"),
                acp::SessionConfigOptionValue::value_id("ultra_fast"),
            ))
        );
        assert_eq!(
            speed_value(&options, Some("turbo-mode")),
            Some((
                acp::SessionConfigId::new("speed"),
                acp::SessionConfigOptionValue::value_id("turbo_mode"),
            ))
        );

        let active_ultrafast = vec![
            acp::SessionConfigOption::select(
                "speed",
                "Inference Speed",
                "ultra_fast",
                vec![
                    acp::SessionConfigSelectOption::new("standard", "Standard"),
                    acp::SessionConfigSelectOption::new("fast", "Fast"),
                    acp::SessionConfigSelectOption::new("ultra_fast", "Ultra Fast"),
                ],
            )
            .category(acp::SessionConfigOptionCategory::Other("speed".to_string())),
        ];
        assert_eq!(
            current_service_tier(&active_ultrafast),
            Some("ultrafast".to_string())
        );
        assert_eq!(
            speed_value(&active_ultrafast, Some("default")),
            Some((
                acp::SessionConfigId::new("speed"),
                acp::SessionConfigOptionValue::value_id("standard"),
            ))
        );
    }

    #[test]
    fn catalog_capabilities_changed_tracks_speed_and_ignores_current_selection() {
        let model_opt = |current: &str| {
            select(
                "model",
                acp::SessionConfigOptionCategory::Model,
                &["opus", "haiku"],
                current,
            )
        };
        let speed_opt = |current: bool| {
            acp::SessionConfigOption::boolean("fast", "Fast mode", current)
                .category(acp::SessionConfigOptionCategory::Other("speed".to_string()))
        };
        let a = vec![model_opt("opus"), speed_opt(false)];
        let b = vec![model_opt("opus"), speed_opt(true)];
        let c = vec![model_opt("haiku")];
        assert!(!catalog_capabilities_changed(&a, &b));
        assert!(catalog_capabilities_changed(&a, &c));
    }
}
