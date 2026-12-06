import type { LintRule } from "../types.js";

import { endlessMethodRule } from "./syntax_compat/endlessMethod.js";
import { hashValueOmissionRule } from "./syntax_compat/hashValueOmission.js";
import { numberedParametersRule } from "./syntax_compat/numberedParameters.js";
import { patternMatchingRule } from "./syntax_compat/patternMatching.js";
import { safeNavigationRule } from "./syntax_compat/safeNavigation.js";
import { squigglyHeredocRule } from "./syntax_compat/squigglyHeredoc.js";

import { assignmentInConditionRule } from "./lint/assignmentInCondition.js";
import { debuggerRule } from "./lint/debugger.js";
import { duplicateHashKeyRule } from "./lint/duplicateHashKey.js";
import { emptyEnsureRule } from "./lint/emptyEnsure.js";
import { floatComparisonRule } from "./lint/floatComparison.js";
import { rescueExceptionRule } from "./lint/rescueException.js";

import { findEachRule } from "./rails/findEach.js";
import { httpStatusRule } from "./rails/httpStatus.js";
import { outputRule } from "./rails/output.js";
import { pluckRule } from "./rails/pluck.js";
import { saveBangRule } from "./rails/saveBang.js";

import { evalRule } from "./security/eval.js";
import { marshalLoadRule } from "./security/marshalLoad.js";
import { yamlLoadRule } from "./security/yamlLoad.js";

import { trailingWhitespaceRule } from "./layout/trailingWhitespace.js";

import { frozenStringLiteralCommentRule } from "./style/frozenStringLiteralComment.js";
import { redundantReturnRule } from "./style/redundantReturn.js";

import { performanceCountRule } from "./performance/count.js";
import { performanceDetectRule } from "./performance/detect.js";
import { performanceFlatMapRule } from "./performance/flatMap.js";

export const SYNTAX_COMPAT_RULES: readonly LintRule[] = [
  safeNavigationRule,
  squigglyHeredocRule,
  numberedParametersRule,
  patternMatchingRule,
  endlessMethodRule,
  hashValueOmissionRule,
];

export const LINT_RULES: readonly LintRule[] = [
  debuggerRule,
  assignmentInConditionRule,
  duplicateHashKeyRule,
  emptyEnsureRule,
  floatComparisonRule,
  rescueExceptionRule,
];

export const RAILS_RULES: readonly LintRule[] = [
  outputRule,
  findEachRule,
  pluckRule,
  httpStatusRule,
  saveBangRule,
];

export const SECURITY_RULES: readonly LintRule[] = [
  evalRule,
  yamlLoadRule,
  marshalLoadRule,
];

export const LAYOUT_RULES: readonly LintRule[] = [trailingWhitespaceRule];

export const STYLE_RULES: readonly LintRule[] = [
  frozenStringLiteralCommentRule,
  redundantReturnRule,
];

export const PERFORMANCE_RULES: readonly LintRule[] = [
  performanceDetectRule,
  performanceCountRule,
  performanceFlatMapRule,
];

export const ALL_RULES: readonly LintRule[] = [
  ...SYNTAX_COMPAT_RULES,
  ...LINT_RULES,
  ...RAILS_RULES,
  ...SECURITY_RULES,
  ...LAYOUT_RULES,
  ...STYLE_RULES,
  ...PERFORMANCE_RULES,
];
