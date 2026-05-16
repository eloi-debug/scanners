'use strict';

/**
 * scanner-shared
 * Single entry point. Importing modules can do either:
 *
 *   const shared = require('scanner-shared');
 *   shared.telegram.sendAlert(...);
 *
 * or import a specific util:
 *
 *   const { sendAlert } = require('scanner-shared/telegram');
 */

const alertSchema   = require('./alertSchema');
const logger        = require('./logger');
const telegram      = require('./telegram');
const goplus        = require('./goplus');
const deployer      = require('./deployer');
const scoring       = require('./scoring');
const highConviction = require('./highConviction');

module.exports = {
  // Namespaced
  alertSchema,
  logger,
  telegram,
  goplus,
  deployer,
  scoring,
  highConviction,

  // Re-exports for ergonomic destructuring
  validateAlert    : alertSchema.validateAlert,
  assertAlert      : alertSchema.assertAlert,
  createLogger     : logger.createLogger,
  sendAlert        : telegram.sendAlert,
  sendText         : telegram.sendText,
  renderAlert      : telegram.renderAlert,
  checkToken       : goplus.checkToken,
  analyzeDeployer  : deployer.analyzeDeployer,
  scoreDeployer    : deployer.scoreDeployer,
  calculateScore   : scoring.calculateScore,
  createDispatcher : highConviction.createDispatcher,
};
