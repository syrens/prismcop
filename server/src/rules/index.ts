import type { LintRule } from "../types.js";

import { anonymousBlockForwardingRule } from "./syntax_compat/anonymousBlockForwarding.js";
import { anonymousRestForwardingRule } from "./syntax_compat/anonymousRestForwarding.js";
import { endlessMethodRule } from "./syntax_compat/endlessMethod.js";
import { hashValueOmissionRule } from "./syntax_compat/hashValueOmission.js";
import { itBlockParameterRule } from "./syntax_compat/itBlockParameter.js";
import { numberedParametersRule } from "./syntax_compat/numberedParameters.js";
import { patternMatchingRule } from "./syntax_compat/patternMatching.js";
import { safeNavigationRule } from "./syntax_compat/safeNavigation.js";
import { squigglyHeredocRule } from "./syntax_compat/squigglyHeredoc.js";

import { ambiguousAssignmentRule } from "./lint/ambiguousAssignment.js";
import { assignmentInConditionRule } from "./lint/assignmentInCondition.js";
import { debuggerRule } from "./lint/debugger.js";
import { disableCommentWithoutReasonRule } from "./lint/disableCommentWithoutReason.js";
import { duplicateBranchRule } from "./lint/duplicateBranch.js";
import { duplicateHashKeyRule } from "./lint/duplicateHashKey.js";
import { duplicateMethodsRule } from "./lint/duplicateMethods.js";
import { emptyEnsureRule } from "./lint/emptyEnsure.js";
import { floatComparisonRule } from "./lint/floatComparison.js";
import { objectSpaceId2RefRule } from "./lint/objectSpaceId2Ref.js";
import { predicateReturnRule } from "./lint/predicateReturn.js";
import { redundantCopDisableDirectiveRule } from "./lint/redundantCopDisableDirective.js";
import { rescueExceptionRule } from "./lint/rescueException.js";
import { returnInVoidContextRule } from "./lint/returnInVoidContext.js";
import { ruby2KeywordsRule } from "./lint/ruby2Keywords.js";
import { safeNavigationChainRule } from "./lint/safeNavigationChain.js";
import { shadowingOuterLocalVariableRule } from "./lint/shadowingOuterLocalVariable.js";
import { suppressedExceptionRule } from "./lint/suppressedException.js";
import { toSetArgumentsRule } from "./lint/toSetArguments.js";
import { unreachableCodeRule } from "./lint/unreachableCode.js";
import { unusedBlockArgumentRule } from "./lint/unusedBlockArgument.js";
import { unusedMethodArgumentRule } from "./lint/unusedMethodArgument.js";
import { uselessAssignmentRule } from "./lint/uselessAssignment.js";
import { voidRule } from "./lint/void.js";

import { railsBlankRule } from "./rails/blank.js";
import { duplicateAssociationRule } from "./rails/duplicateAssociation.js";
import { enumHashRule } from "./rails/enumHash.js";
import { environmentVariableAccessRule } from "./rails/environmentVariableAccess.js";
import { findByRule } from "./rails/findBy.js";
import { findByOrAssignmentMemoizationRule } from "./rails/findByOrAssignmentMemoization.js";
import { findEachRule } from "./rails/findEach.js";
import { hasManyOrHasOneDependentRule } from "./rails/hasManyOrHasOneDependent.js";
import { httpPositionalArgumentsRule } from "./rails/httpPositionalArguments.js";
import { httpStatusRule } from "./rails/httpStatus.js";
import { multipleRoutePathsRule } from "./rails/multipleRoutePaths.js";
import { negateIncludeRule } from "./rails/negateInclude.js";
import { outputRule } from "./rails/output.js";
import { outputSafetyRule } from "./rails/outputSafety.js";
import { permitAllParametersRule } from "./rails/permitAllParameters.js";
import { pluckRule } from "./rails/pluck.js";
import { pluckInWhereRule } from "./rails/pluckInWhere.js";
import { railsPresentRule } from "./rails/present.js";
import { redirectBackOrToRule } from "./rails/redirectBackOrTo.js";
import { reversibleMigrationRule } from "./rails/reversibleMigration.js";
import { saveBangRule } from "./rails/saveBang.js";
import { skipsModelValidationsRule } from "./rails/skipsModelValidations.js";
import { sqlInjectionRule } from "./rails/sqlInjection.js";
import { strongParametersExpectRule } from "./rails/strongParametersExpect.js";
import { timeZoneRule } from "./rails/timeZone.js";
import { whereExistsRule } from "./rails/whereExists.js";
import { whereNotRule } from "./rails/whereNot.js";

import { evalRule } from "./security/eval.js";
import { ioMethodsRule } from "./security/ioMethods.js";
import { jsonLoadRule } from "./security/jsonLoad.js";
import { marshalLoadRule } from "./security/marshalLoad.js";
import { securityOpenRule } from "./security/open.js";
import { yamlLoadRule } from "./security/yamlLoad.js";

import { trailingEmptyLinesRule } from "./layout/trailingEmptyLines.js";
import { trailingWhitespaceRule } from "./layout/trailingWhitespace.js";

import { documentationRule } from "./style/documentation.js";
import { documentationMethodRule } from "./style/documentationMethod.js";
import { frozenStringLiteralCommentRule } from "./style/frozenStringLiteralComment.js";
import { guardClauseRule } from "./style/guardClause.js";
import { hashSyntaxRule } from "./style/hashSyntax.js";
import { redundantReturnRule } from "./style/redundantReturn.js";

import { performanceCountRule } from "./performance/count.js";
import { performanceDetectRule } from "./performance/detect.js";
import { performanceFlatMapRule } from "./performance/flatMap.js";
import { performanceMapCompactRule } from "./performance/mapCompact.js";

import { classAndModuleCamelCaseRule } from "./naming/classAndModuleCamelCase.js";
import { constantNameRule } from "./naming/constantName.js";
import { methodNameRule } from "./naming/methodName.js";
import { predicatePrefixRule } from "./naming/predicatePrefix.js";

import { duplicatedGemRule } from "./bundler/duplicatedGem.js";
import { requiredRubyVersionRule } from "./gemspec/requiredRubyVersion.js";
import { cyclomaticComplexityRule } from "./metrics/cyclomaticComplexity.js";

export const DOCS_BASE_URL =
  "https://github.com/syrens/prismcop/blob/main/docs/cops";

export const SYNTAX_COMPAT_RULES: readonly LintRule[] = [
  safeNavigationRule,
  squigglyHeredocRule,
  numberedParametersRule,
  patternMatchingRule,
  endlessMethodRule,
  hashValueOmissionRule,
  anonymousBlockForwardingRule,
  anonymousRestForwardingRule,
  itBlockParameterRule,
];

export const LINT_RULES: readonly LintRule[] = [
  debuggerRule,
  disableCommentWithoutReasonRule,
  ambiguousAssignmentRule,
  assignmentInConditionRule,
  duplicateBranchRule,
  duplicateHashKeyRule,
  duplicateMethodsRule,
  emptyEnsureRule,
  floatComparisonRule,
  objectSpaceId2RefRule,
  predicateReturnRule,
  redundantCopDisableDirectiveRule,
  rescueExceptionRule,
  returnInVoidContextRule,
  ruby2KeywordsRule,
  safeNavigationChainRule,
  shadowingOuterLocalVariableRule,
  suppressedExceptionRule,
  toSetArgumentsRule,
  unreachableCodeRule,
  unusedMethodArgumentRule,
  unusedBlockArgumentRule,
  uselessAssignmentRule,
  voidRule,
];

export const RAILS_RULES: readonly LintRule[] = [
  outputRule,
  outputSafetyRule,
  permitAllParametersRule,
  findByRule,
  findByOrAssignmentMemoizationRule,
  findEachRule,
  multipleRoutePathsRule,
  negateIncludeRule,
  pluckRule,
  pluckInWhereRule,
  redirectBackOrToRule,
  reversibleMigrationRule,
  whereExistsRule,
  whereNotRule,
  duplicateAssociationRule,
  httpPositionalArgumentsRule,
  httpStatusRule,
  saveBangRule,
  skipsModelValidationsRule,
  sqlInjectionRule,
  strongParametersExpectRule,
  timeZoneRule,
  environmentVariableAccessRule,
  hasManyOrHasOneDependentRule,
  railsBlankRule,
  railsPresentRule,
  enumHashRule,
];

export const SECURITY_RULES: readonly LintRule[] = [
  evalRule,
  ioMethodsRule,
  jsonLoadRule,
  securityOpenRule,
  yamlLoadRule,
  marshalLoadRule,
];

export const LAYOUT_RULES: readonly LintRule[] = [
  trailingWhitespaceRule,
  trailingEmptyLinesRule,
];

export const STYLE_RULES: readonly LintRule[] = [
  frozenStringLiteralCommentRule,
  redundantReturnRule,
  hashSyntaxRule,
  guardClauseRule,
  documentationRule,
  documentationMethodRule,
];

export const PERFORMANCE_RULES: readonly LintRule[] = [
  performanceDetectRule,
  performanceCountRule,
  performanceFlatMapRule,
  performanceMapCompactRule,
];

export const NAMING_RULES: readonly LintRule[] = [
  methodNameRule,
  classAndModuleCamelCaseRule,
  constantNameRule,
  predicatePrefixRule,
];

export const BUNDLER_RULES: readonly LintRule[] = [duplicatedGemRule];

export const GEMSPEC_RULES: readonly LintRule[] = [requiredRubyVersionRule];

export const METRICS_RULES: readonly LintRule[] = [cyclomaticComplexityRule];

export const ALL_RULES: readonly LintRule[] = [
  ...SYNTAX_COMPAT_RULES,
  ...LINT_RULES,
  ...RAILS_RULES,
  ...SECURITY_RULES,
  ...LAYOUT_RULES,
  ...STYLE_RULES,
  ...PERFORMANCE_RULES,
  ...NAMING_RULES,
  ...BUNDLER_RULES,
  ...GEMSPEC_RULES,
  ...METRICS_RULES,
];

const RULE_DOC_URLS = new Map<string, string>();
for (const rule of ALL_RULES) {
  if (rule.docSlug) {
    RULE_DOC_URLS.set(rule.code, `${DOCS_BASE_URL}/${rule.docSlug}.md`);
  }
}

/**
 * Returns the GitHub documentation URL for a cop if it defines `docSlug`.
 */
export function getRuleDocUrl(code: string): string | undefined {
  return RULE_DOC_URLS.get(code);
}
