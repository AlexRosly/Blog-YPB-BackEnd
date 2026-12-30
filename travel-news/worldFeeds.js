'use strict';

// Airline and airport newsrooms also publish large volumes of corporate
// stories. Require an actual passenger-facing change, not just a place name.
function aviation(text) {
  if (/\b(simulators?|cargo|tax|logistics|results|taking delivery|takes delivery|orders?|recruits?|staff|charity|auction|industrial|record|sustainable fuels?|memorandum|commemorates?|training centre)\b/.test(text)) return null;
  if (/\b(flight operations updates|border checks?|passport control|entry rules?|security checks?)\b/.test(text)) return 'Travel Alerts';
  if (/\b(expands? (?:\w+ ){0,3}network|adds? .{1,90} to (its|the) network|first .{0,28}flight to|new (?:\w+ ){0,2}destinations?|refreshed international terminal|free (?:\w+ ){0,4}wi fi|resumes? (?:\w+ ){0,3}flights?|introduce[sd]? (?:\w+ ){0,3}service to|brisbane connects to .{0,50}airport)\b/.test(text)) return 'Flights';
  return undefined;
}
const pressPage = { body: 'article.div_text_companyprofile', classify: aviation };
module.exports = {
  klm: pressPage,
  swiss: pressPage,
  bne: pressPage,
  brussels: { body: 'article > div[class*=ContentRenderer] > section.prezly-slate-document', classify: aviation },
  torontocity: {
    body: '#page-content .pagecontent',
    classify(text) {
      if (!/\b(festivals?|parades?|fireworks|rinks?|beaches|museums?|ferries|ferry|waterfront|island park|public skating|holiday transit|new years eve|public pools)\b/.test(text)) return null;
      if (/\b(cancelled|canceled|restricted|restrictions|temporarily|closure|closes?|road closures?)\b/.test(text)) return 'Travel Alerts';
      return /\b(opens?|opening|reopens?|begins?|returns?|dates?|weekend|starts?|schedules?|new|extended|additional|launches?)\b/.test(text) ? 'Destinations' : null;
    },
  },
};
