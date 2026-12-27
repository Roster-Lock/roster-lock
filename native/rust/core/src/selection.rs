//! runSelection (room protocol 7): validates every player's picks against the
//! lock and merges them into the final selection. A port of core/shared's
//! validate-select; every machine must reach the same result, so this
//! follows the TypeScript step for step (its error messages aren't part of
//! the protocol, only whether it fails).

use crate::canonical_json::cmp_utf16;
use crate::Error;
use serde_json::{json, Map, Value};
use std::collections::HashSet;

/// Runs one of the lock's scripts (`entry` is an UntrustedScriptRef,
/// `{ src, method? }`) for a ScriptPurposeInput and returns its raw result.
pub trait ScriptRunner {
    fn run(
        &mut self,
        config: &Value,
        random_seeds: &[String],
        purpose: &Value,
        entry: &Value,
    ) -> Result<Value, Error>;
}

fn err(message: impl Into<String>) -> Error {
    Error::new(message)
}

/// An object's keys in JavaScript order: integer-like keys ascending, then
/// the rest in insertion order. Scripts receive lists built this way.
pub fn js_keys(map: &Map<String, Value>) -> Vec<String> {
    let is_index = |key: &str| {
        (key == "0"
            || (!key.starts_with('0')
                && !key.is_empty()
                && key.bytes().all(|b| b.is_ascii_digit())))
            && key.parse::<u64>().is_ok_and(|n| n < u32::MAX as u64)
    };
    let mut indexes: Vec<&String> = map.keys().filter(|k| is_index(k)).collect();
    indexes.sort_by_key(|k| k.parse::<u64>().unwrap());
    indexes
        .into_iter()
        .chain(map.keys().filter(|k| !is_index(k)))
        .cloned()
        .collect()
}

fn as_object<'a>(value: &'a Value, what: &str) -> Result<&'a Map<String, Value>, Error> {
    value
        .as_object()
        .ok_or_else(|| err(format!("{what} must be an object")))
}

fn as_array<'a>(value: &'a Value, what: &str) -> Result<&'a Vec<Value>, Error> {
    value
        .as_array()
        .ok_or_else(|| err(format!("{what} must be an array")))
}

// ---------------------------------------------------------------- roster checks

/// ensurePiecesAreInRoster: every piece is in the roster, and its required
/// pieces match what the roster says - recursively.
fn ensure_pieces_in_roster(
    config: &Value,
    piece_type: &str,
    pieces: &[Value],
) -> Result<(), Error> {
    let requires = as_array(
        &config["engine"]["pieceDefinitions"][piece_type]["requires"],
        "requires",
    )?;
    let require_set: HashSet<&str> = requires.iter().filter_map(Value::as_str).collect();
    if require_set.len() != requires.len() {
        return Err(err(format!("{piece_type} requires has duplicate items")));
    }
    let roster = as_array(
        &config["rosters"][piece_type],
        &format!("roster {piece_type}"),
    )?;
    for piece in pieces {
        let id = piece["id"]
            .as_str()
            .ok_or_else(|| err("piece id must be a string"))?;
        let roster_piece = roster
            .iter()
            .find(|p| p["id"].as_str() == Some(id))
            .ok_or_else(|| err(format!("Piece {id} is not in the roster")))?;
        let required = as_object(&piece["required"], "required")?;
        if required.len() != require_set.len() {
            return Err(err(format!(
                "Piece {id} has incorrect number of required keys"
            )));
        }
        for (required_type, entry) in required {
            if !require_set.contains(required_type.as_str()) {
                return Err(err(format!(
                    "Piece {id} is missing required piece type {required_type}"
                )));
            }
            let roster_required = roster_piece["requiredPieces"]
                .get(required_type)
                .ok_or_else(|| {
                    err(format!(
                        "Roster Piece {id} missing required {required_type}"
                    ))
                })?;
            let expected = as_array(&roster_required["expected"], "expected")?;
            let mandatory = as_array(&entry["mandatory"], "mandatory")?;
            if expected.len() != mandatory.len() {
                return Err(err(format!(
                    "Piece {id} has incorrect number of required pieces for {required_type}"
                )));
            }
            for (index, (expected_id, chosen)) in expected.iter().zip(mandatory).enumerate() {
                if expected_id.as_str() != chosen["id"].as_str() {
                    return Err(err(format!(
                        "Piece {id} has incorrect required piece of {required_type} at {index}"
                    )));
                }
            }
            ensure_pieces_in_roster(config, required_type, mandatory)?;
            let selectable = as_array(&entry["selectable"], "selectable")?;
            if roster_required["selectable"] != Value::Bool(true) && !selectable.is_empty() {
                return Err(err(format!(
                    "Piece {id} does not allow custom selection for {required_type}"
                )));
            }
            ensure_pieces_in_roster(config, required_type, selectable)?;
        }
    }
    Ok(())
}

fn validate_count(count: &Value, selections: &[Value]) -> Result<(), Error> {
    let len = selections.len() as i64;
    match count {
        Value::String(s) if s == "*" => Ok(()),
        Value::Array(range) => {
            let min = range.first().and_then(Value::as_i64).unwrap_or(0);
            if len < min {
                return Err(err(format!("Expected at least {min} pieces, got {len}")));
            }
            match range.get(1) {
                Some(Value::String(s)) if s == "*" => Ok(()),
                Some(max) if max.as_i64().is_some_and(|max| len > max) => {
                    Err(err(format!("Expected at most {max} pieces, got {len}")))
                }
                _ => Ok(()),
            }
        }
        exact if exact.as_i64().is_some_and(|n| n != len) => {
            Err(err(format!("Expected {exact} pieces, got {len}")))
        }
        _ => Ok(()),
    }
}

fn validate_user_selection(
    config: &Value,
    piece_type: &str,
    selections: &[Value],
    validation: &Value,
) -> Result<(), Error> {
    ensure_pieces_in_roster(config, piece_type, selections)?;
    if validation.is_null() {
        return Ok(());
    }
    validate_count(&validation["count"], selections)?;
    let ban_list: Vec<&str> = validation["banList"]
        .as_array()
        .map(|b| b.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let mut seen = HashSet::new();
    for piece in selections {
        let id = piece["id"].as_str().unwrap_or_default();
        if ban_list.contains(&id) {
            return Err(err(format!("Banned piece {id} selected for {piece_type}")));
        }
        if validation["unique"] == Value::Bool(true) && !seen.insert(id) {
            return Err(err(format!(
                "Duplicate piece {id} selected for {piece_type}"
            )));
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- script results

/// handleValidationResult: what a validation script's return value means.
fn check_validation_result(result: Result<Value, Error>) -> Result<(), Error> {
    const INVALID: &str = "Invalid return type for validation";
    const FAILED: &str = "Validation Failed";
    match result? {
        Value::Null | Value::Bool(true) => Ok(()),
        Value::Bool(false) => Err(err(FAILED)),
        Value::String(reason) => Err(err(reason)),
        Value::Array(items) => match items.first() {
            Some(Value::Bool(true)) => Ok(()),
            Some(Value::Bool(false)) => {
                Err(err(items.get(1).and_then(Value::as_str).unwrap_or(FAILED)))
            }
            _ => Err(err(INVALID)),
        },
        _ => Err(err(INVALID)),
    }
}

fn is_empty_object(v: &Value) -> bool {
    v.as_object().is_some_and(Map::is_empty)
}

/// Script runners can't tell an empty list from an empty map, so empty
/// containers are swapped into the kind SelectedPiece expects (core/shared
/// cast-result.ts).
fn normalize_piece_list(value: &Value) -> Value {
    if is_empty_object(value) {
        return json!([]);
    }
    match value {
        Value::Array(items) => Value::Array(items.iter().map(normalize_piece).collect()),
        other => other.clone(),
    }
}

fn normalize_piece(value: &Value) -> Value {
    let Some(piece) = value.as_object() else {
        return value.clone();
    };
    let mut piece = piece.clone();
    let Some(required) = piece.get("required").cloned() else {
        return Value::Object(piece);
    };
    let required = if required.as_array().is_some_and(Vec::is_empty) {
        json!({})
    } else {
        required
    };
    if let Some(entries) = required.as_object() {
        let mut normalized = Map::new();
        for (piece_type, entry) in entries {
            let mut entry = entry.clone();
            if let Some(lists) = entry.as_object_mut() {
                for key in ["mandatory", "selectable"] {
                    if let Some(list) = lists.get(key) {
                        let fixed = normalize_piece_list(list);
                        lists.insert(key.into(), fixed);
                    }
                }
            }
            normalized.insert(piece_type.clone(), entry);
        }
        piece.insert("required".into(), Value::Object(normalized));
    } else {
        piece.insert("required".into(), required);
    }
    Value::Object(piece)
}

/// The strict SelectedPiece schema: exactly `id` and `required`, each
/// required entry exactly `mandatory` and `selectable`.
fn check_selected_piece(value: &Value) -> Result<(), Error> {
    let invalid = || err("doesn't match the SelectedPiece schema");
    let piece = value.as_object().ok_or_else(invalid)?;
    if piece.len() != 2 || !piece.get("id").is_some_and(Value::is_string) {
        return Err(invalid());
    }
    for entry in piece
        .get("required")
        .and_then(Value::as_object)
        .ok_or_else(invalid)?
        .values()
    {
        let entry = entry.as_object().ok_or_else(invalid)?;
        if entry.len() != 2 {
            return Err(invalid());
        }
        for key in ["mandatory", "selectable"] {
            for item in entry
                .get(key)
                .and_then(Value::as_array)
                .ok_or_else(invalid)?
            {
                check_selected_piece(item)?;
            }
        }
    }
    Ok(())
}

/// A UserSelection: piece type to a list of SelectedPieces (strict schema).
pub fn check_user_selection(value: &Value) -> Result<(), Error> {
    let map = value
        .as_object()
        .ok_or_else(|| err("a user selection must be an object"))?;
    for list in map.values() {
        for piece in as_array(list, "selection")? {
            check_selected_piece(piece)?;
        }
    }
    Ok(())
}

fn cast_shared_result(raw: &Value) -> Result<Value, Error> {
    let value = normalize_piece_list(raw);
    for piece in as_array(&value, "merge result")? {
        check_selected_piece(piece)?;
    }
    Ok(value)
}

fn cast_personal_result(raw: &Value) -> Result<Value, Error> {
    let value = if raw.as_array().is_some_and(Vec::is_empty) {
        json!({})
    } else {
        raw.clone()
    };
    let Some(map) = value.as_object() else {
        return Err(err("merge result must be an object"));
    };
    let mut normalized = Map::new();
    for (player, list) in map {
        let list = normalize_piece_list(list);
        for piece in as_array(&list, "merge result list")? {
            check_selected_piece(piece)?;
        }
        normalized.insert(player.clone(), list);
    }
    Ok(Value::Object(normalized))
}

// ---------------------------------------------------------------- selection types

fn strategy_of<'a>(config: &'a Value, piece_type: &str) -> Result<&'a str, Error> {
    config["engine"]["pieceDefinitions"][piece_type]["selectionStrategy"]
        .as_str()
        .ok_or_else(|| err(format!("Missing piece config for {piece_type}")))
}

fn game_controlled(
    config: &Value,
    users: &[String],
    piece_type: &str,
    game_controlled: &Value,
) -> Result<Value, Error> {
    let strategy = strategy_of(config, piece_type)?;
    if strategy == "mandatory" || strategy == "on demand" {
        return Err(err(format!(
            "{strategy} piece {piece_type} cannot be game controlled"
        )));
    }
    let selections = game_controlled
        .get(piece_type)
        .filter(|v| !v.is_null())
        .ok_or_else(|| err(format!("Missing selections for {piece_type}")))?;
    if strategy == "shared" {
        let pieces = as_array(selections, "Shared Selection")?;
        ensure_pieces_in_roster(config, piece_type, pieces)?;
        return Ok(json!({ "type": "shared", "value": selections }));
    }
    let map = as_object(selections, "Personal Selection")?;
    for user in users {
        let pieces = map
            .get(user)
            .filter(|v| !v.is_null())
            .ok_or_else(|| err(format!("Missing selection for {user}")))?;
        ensure_pieces_in_roster(config, piece_type, as_array(pieces, "selection")?)?;
    }
    Ok(json!({ "type": "personal", "value": selections }))
}

fn preselected(
    config: &Value,
    users: &[String],
    piece_type: &str,
    selection: &Value,
) -> Result<Value, Error> {
    let strategy = strategy_of(config, piece_type)?;
    if strategy == "mandatory" || strategy == "on demand" {
        return Err(err(format!(
            "{strategy} piece {piece_type} cannot be preselected"
        )));
    }
    let pieces = &selection["pieces"];
    ensure_pieces_in_roster(config, piece_type, as_array(pieces, "pieces")?)?;
    if strategy == "shared" {
        return Ok(json!({ "type": "shared", "value": pieces }));
    }
    let value: Map<String, Value> = users
        .iter()
        .map(|user| (user.clone(), pieces.clone()))
        .collect();
    Ok(json!({ "type": "personal", "value": value }))
}

#[allow(clippy::too_many_arguments)]
fn normal(
    config: &Value,
    seeds: &[String],
    users: &[String],
    piece_type: &str,
    selection: &Value,
    all_selections: &Map<String, Value>,
    runner: &mut dyn ScriptRunner,
) -> Result<Value, Error> {
    let strategy = strategy_of(config, piece_type)?;
    if strategy == "mandatory" || strategy == "on demand" {
        return Err(err(format!(
            "{strategy} piece {piece_type} cannot be normal"
        )));
    }
    let validation = &selection["validation"];
    let mut users_selections = Map::new();
    for user in users {
        let picks = all_selections[user]
            .get(piece_type)
            .filter(|v| !v.is_null())
            .ok_or_else(|| err(format!("Missing selections for {piece_type}")))?;
        validate_user_selection(
            config,
            piece_type,
            as_array(picks, "selections")?,
            validation,
        )?;
        for script in validation["customValidation"]
            .as_array()
            .into_iter()
            .flatten()
        {
            let purpose = json!({ "type": "piece-user-validation", "pieceType": piece_type, "userId": user, "input": picks });
            check_validation_result(runner.run(config, seeds, &purpose, script))?;
        }
        users_selections.insert(user.clone(), picks.clone());
    }
    let merge = &selection["mergeAlgorithm"];
    if strategy == "shared" && merge.is_null() {
        return Err(err(format!(
            "Shared piece {piece_type} is missing merge algorithm"
        )));
    }
    if merge.is_null() {
        return Ok(json!({ "type": "personal", "value": users_selections }));
    }
    let purpose = json!({ "type": "piece-merge", "pieceType": piece_type, "users": users, "input": users_selections });
    let raw = runner.run(config, seeds, &purpose, merge)?;
    if strategy == "shared" {
        let merged = cast_shared_result(&raw)?;
        ensure_pieces_in_roster(config, piece_type, as_array(&merged, "merge result")?)?;
        return Ok(json!({ "type": "shared", "value": merged }));
    }
    let merged = cast_personal_result(&raw)?;
    for user in users {
        let pieces = merged
            .get(user)
            .ok_or_else(|| err(format!("Missing selection for {user}")))?;
        ensure_pieces_in_roster(config, piece_type, as_array(pieces, "selection")?)?;
    }
    Ok(json!({ "type": "personal", "value": merged }))
}

// ---------------------------------------------------------------- runSelection

/// A mandatory piece's own required pieces are what its roster entry expects
/// - nobody's around to choose a "selectable" one, so those stay empty.
fn resolve_mandatory_piece(config: &Value, piece_type: &str, piece_id: &str) -> Result<Value, Error> {
    let piece = config["rosters"][piece_type]
        .as_array()
        .and_then(|roster| roster.iter().find(|p| p["id"].as_str() == Some(piece_id)))
        .ok_or_else(|| err(format!("Piece {piece_id} is not in the {piece_type} roster")))?;
    let mut required = Map::new();
    for required_type in as_array(
        &config["engine"]["pieceDefinitions"][piece_type]["requires"],
        "requires",
    )? {
        let required_type = required_type
            .as_str()
            .ok_or_else(|| err("requires must be strings"))?;
        let requirement = piece["requiredPieces"]
            .get(required_type)
            .filter(|v| !v.is_null())
            .ok_or_else(|| {
                err(format!(
                    "Piece {piece_id} is missing required piece type {required_type}"
                ))
            })?;
        let mandatory = as_array(&requirement["expected"], "expected")?
            .iter()
            .map(|id| {
                let id = id.as_str().ok_or_else(|| err("expected must be strings"))?;
                resolve_mandatory_piece(config, required_type, id)
            })
            .collect::<Result<Vec<Value>, Error>>()?;
        required.insert(
            required_type.to_string(),
            json!({ "mandatory": mandatory, "selectable": [] }),
        );
    }
    Ok(json!({ "id": piece_id, "required": required }))
}

/// `user_inputs` maps PlayerId to `{ userSelection, randomSeed }`;
/// `game_controlled` maps piece type to the game's own picks. Returns the
/// FinalSelection.
pub fn run_selection(
    config: &Value,
    game_controlled_selections: &Value,
    user_inputs: &Value,
    runner: &mut dyn ScriptRunner,
) -> Result<Value, Error> {
    let inputs = as_object(user_inputs, "userInputs")?;
    // Sorted, so every machine builds the same seed list whatever order it
    // decrypted the players in.
    let mut users: Vec<String> = inputs.keys().cloned().collect();
    users.sort_by(|a, b| cmp_utf16(a, b));
    let mut seeds = Vec::new();
    let mut all_selections = Map::new();
    for user in &users {
        let input = &inputs[user];
        seeds.push(
            input["randomSeed"]
                .as_str()
                .ok_or_else(|| err("randomSeed must be a string"))?
                .to_string(),
        );
        all_selections.insert(user.clone(), input["userSelection"].clone());
    }

    let definitions = as_object(&config["engine"]["pieceDefinitions"], "pieceDefinitions")?;
    let mut final_selection = Map::new();
    for piece_type in js_keys(definitions) {
        match strategy_of(config, &piece_type)? {
            "on demand" => continue,
            // Nobody picks a mandatory piece: every machine downloads the
            // whole roster for that type, so it's a shared selection of every
            // piece, in roster order.
            "mandatory" => {
                let roster = config["rosters"]
                    .get(&piece_type)
                    .filter(|v| !v.is_null())
                    .ok_or_else(|| {
                        err(format!("Missing roster for mandatory piece {piece_type}"))
                    })?;
                let pieces = as_array(roster, "roster")?
                    .iter()
                    .map(|piece| {
                        let id = piece["id"]
                            .as_str()
                            .ok_or_else(|| err("piece id must be a string"))?;
                        resolve_mandatory_piece(config, &piece_type, id)
                    })
                    .collect::<Result<Vec<Value>, Error>>()?;
                final_selection.insert(
                    piece_type,
                    json!({ "type": "shared", "value": pieces }),
                );
                continue;
            }
            _ => {}
        }
        let selection = config["selection"]["piece"]
            .get(&piece_type)
            .filter(|v| !v.is_null())
            .ok_or_else(|| err(format!("Missing selection config for {piece_type}")))?;
        let result = match selection["type"].as_str() {
            Some("game-controlled") => {
                game_controlled(config, &users, &piece_type, game_controlled_selections)?
            }
            Some("preselected") => preselected(config, &users, &piece_type, selection)?,
            Some("normal") => normal(
                config,
                &seeds,
                &users,
                &piece_type,
                selection,
                &all_selections,
                runner,
            )?,
            other => {
                return Err(err(format!(
                    "Unknown Selection Type {}",
                    other.unwrap_or("?")
                )))
            }
        };
        final_selection.insert(piece_type, result);
    }

    if let Some(scripts) = config["selection"]["globalValidation"].as_array() {
        let stripped: Map<String, Value> = final_selection
            .iter()
            .map(|(k, v)| (k.clone(), v["value"].clone()))
            .collect();
        let purpose = json!({
            "type": "global-validation",
            "users": users,
            "pieceTypes": js_keys(definitions),
            "input": stripped,
        });
        for script in scripts {
            check_validation_result(runner.run(config, &seeds, &purpose, script))?;
        }
    }
    Ok(Value::Object(final_selection))
}
