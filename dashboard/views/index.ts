/**
 * Every dashboard view registers itself on import (see ../registry.ts). To add a view,
 * write a module that calls `registerView(...)` and import it here: one line per view.
 */
import './people.js';
import './outreach.js';
import './legacy.js';
