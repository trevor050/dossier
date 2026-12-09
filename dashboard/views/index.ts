/**
 * Every dashboard view registers itself on import (see ../registry.ts). To add a view,
 * write a module that calls `registerView(...)` and import it here: one line per view.
 */
import './brief.js';
import './visits.js';
import './people.js';
import './segments.js';
import './flows.js';
import './attention.js';
import './sources.js';
import './actions.js';
import './quality.js';
import './live.js';
import './settings.js';
import './inbox.js';
import './outreach.js';
