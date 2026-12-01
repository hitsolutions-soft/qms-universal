#!/usr/bin/env node
/**
 * launch-qms-dev.js
 *
 * Canonical QMS Development (QMS-Dev) isolated launcher.
 * Delegates to the shared isolated launcher implementation while preserving
 * existing workspace runtime compatibility (.qms-dev or existing .lahore-dev).
 */

'use strict';

require('./launch-lahore-dev');
