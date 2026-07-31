#!/usr/bin/env node
/**
 * Structural validator for exported n8n workflow JSON.
 *
 * Catches the failure modes that only show up after you import a workflow into
 * a live instance: a connection pointing at a node that was renamed, a node
 * that nothing routes into, a duplicate name that silently breaks $('Node')
 * lookups, or an API key pasted into a parameter before export.
 *
 * Usage:  node scripts/validate-workflows.mjs [dir]
 * Exits non-zero if any workflow has errors.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const DIR = process.argv[2] ?? 'workflows';

const TRIGGER_PATTERN = /trigger$|\.webhook$|\.cron$|\.interval$|\.executeWorkflowTrigger$/i;

const SECRET_PATTERNS = [
  [/\bsk-[A-Za-z0-9]{20,}/, 'OpenAI-style secret key'],
  [/\bgsk_[A-Za-z0-9]{20,}/, 'Groq secret key'],
  [/\bghp_[A-Za-z0-9]{30,}/, 'GitHub personal access token'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/, 'Slack token'],
  [/\bAIza[A-Za-z0-9_-]{30,}/, 'Google API key'],
  [/Bearer\s+eyJ[A-Za-z0-9._-]{20,}/, 'hardcoded bearer JWT'],
  [/"(api[_-]?key|apiKey|password|secret|token)"\s*:\s*"(?!=|\{\{)[^"]{16,}"/i, 'literal credential value'],
];

let totalErrors = 0;
let totalWarnings = 0;

/** @returns {{errors: string[], warnings: string[]}} */
function validate(raw, fileName) {
  const errors = [];
  const warnings = [];

  let wf;
  try {
    wf = JSON.parse(raw);
  } catch (e) {
    return { errors: [`invalid JSON: ${e.message}`], warnings };
  }

  if (typeof wf.name !== 'string' || !wf.name.trim()) errors.push('missing top-level "name"');
  if (!Array.isArray(wf.nodes)) return { errors: [...errors, 'missing "nodes" array'], warnings };
  if (wf.connections === undefined || wf.connections === null || Array.isArray(wf.connections)) {
    errors.push('missing "connections" object');
  }
  if (wf.nodes.length === 0) errors.push('workflow has no nodes');

  // ── node shape ───────────────────────────────────────────────────────────
  const names = new Set();
  const ids = new Set();

  for (const [i, node] of wf.nodes.entries()) {
    const label = node?.name ? `node "${node.name}"` : `node #${i}`;

    for (const field of ['id', 'name', 'type', 'typeVersion', 'parameters']) {
      if (node?.[field] === undefined) errors.push(`${label}: missing "${field}"`);
    }
    if (!Array.isArray(node?.position) || node.position.length !== 2 ||
        !node.position.every((n) => typeof n === 'number')) {
      errors.push(`${label}: "position" must be [x, y] numbers`);
    }
    if (typeof node?.type === 'string' && !node.type.includes('.')) {
      errors.push(`${label}: type "${node.type}" is not a fully qualified node type`);
    }
    if (node?.name !== undefined) {
      if (names.has(node.name)) errors.push(`duplicate node name "${node.name}" — breaks $('${node.name}') lookups`);
      names.add(node.name);
    }
    if (node?.id !== undefined) {
      if (ids.has(node.id)) errors.push(`duplicate node id "${node.id}"`);
      ids.add(node.id);
    }
    if (node?.credentials && Object.keys(node.credentials).length > 0) {
      warnings.push(`${label}: exports credential references — confirm no secret material is included`);
    }
  }

  // ── connection integrity ─────────────────────────────────────────────────
  const connections = wf.connections ?? {};
  const inbound = new Set();

  for (const [source, outputs] of Object.entries(connections)) {
    if (!names.has(source)) {
      errors.push(`connection source "${source}" does not match any node`);
    }
    for (const branch of Object.values(outputs ?? {})) {
      for (const targets of branch ?? []) {
        for (const target of targets ?? []) {
          if (!names.has(target?.node)) {
            errors.push(`"${source}" connects to unknown node "${target?.node}"`);
          } else {
            inbound.add(target.node);
          }
        }
      }
    }
  }

  for (const node of wf.nodes) {
    const isTrigger = TRIGGER_PATTERN.test(node?.type ?? '');
    if (!isTrigger && !inbound.has(node?.name) && node?.type !== 'n8n-nodes-base.stickyNote') {
      warnings.push(`node "${node?.name}" is unreachable — nothing connects into it`);
    }
  }

  // ── secret scan ──────────────────────────────────────────────────────────
  for (const [pattern, description] of SECRET_PATTERNS) {
    if (pattern.test(raw)) errors.push(`possible ${description} committed in ${fileName}`);
  }

  return { errors, warnings };
}

// ── run ────────────────────────────────────────────────────────────────────

let files;
try {
  files = readdirSync(DIR).filter((f) => f.endsWith('.json')).sort();
} catch {
  console.error(`cannot read directory: ${DIR}`);
  process.exit(1);
}

if (files.length === 0) {
  console.error(`no .json workflows found in ${DIR}`);
  process.exit(1);
}

for (const file of files) {
  const path = join(DIR, file);
  const { errors, warnings } = validate(readFileSync(path, 'utf8'), file);
  totalErrors += errors.length;
  totalWarnings += warnings.length;

  const status = errors.length ? 'FAIL' : warnings.length ? 'WARN' : 'PASS';
  console.log(`${status}  ${path}`);
  for (const e of errors) console.log(`   error   ${e}`);
  for (const w of warnings) console.log(`   warning ${w}`);
}

console.log(`\n${files.length} workflow(s): ${totalErrors} error(s), ${totalWarnings} warning(s)`);
process.exit(totalErrors > 0 ? 1 : 0);
