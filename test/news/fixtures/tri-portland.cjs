'use strict';

// Short, synthetic examples exercising the destinations, services and fare
// conditions. No archived publisher page and no access to a live writer.
const trimet = {
  publisher: 'trimet', date: '2026-12-29', checkedAt: '2026-12-30T03:20:08.914Z', category: 'Travel Deals',
  title: 'Ride free on TriMet in Portland on New Year’s Eve',
  url: 'https://news.trimet.org/2026/12/to-drone-shows-or-cherry-drops-ride-free-on-trimet-this-new-years-eve/',
};
const html = `<meta property="article:published_time" content="2026-12-29T17:18:47Z">
  <article><h1>${trimet.title}</h1><div class="entry-content">
  <p>In Portland the normal fare still applies in the daytime. The first local celebration begins
  at 6 p.m. An outdoor show is expected at 9 p.m. if the weather cooperates.</p>
  <p>Rides on buses, LIFT, MAX and Portland Streetcar will be <a>free starting at 8 p.m</a>.
  on Thursday, Dec. 31, through the end of service.</p>
  The Blue, Green, Yellow and Orange MAX lines have extra trips late that night.<br>
  The Red Line will run on its regular schedule even though the fare waiver also applies.
  <p>Choose Jan. 1 for journey planning beyond midnight. New Year’s Day has Sunday schedules
  for buses, MAX and Portland Streetcar. There is no WES Commuter Rail on New Year’s Day.</p>
  <!--contacts--><div class="sharedaddy"><p>Share this notice</p></div></div></article>`;

const copy = {
  title: 'Portland transit goes fare-free for New Year’s Eve at 8 p.m.',
  country: 'United States',
  summary: 'TriMet rides in Portland are free from 8 p.m. on Dec. 31 until service ends. ' +
    'That gives visitors a way back after the countdown, but a ride to an earlier event still costs the usual fare.',
  description: 'Check the start of Portland’s New Year’s Eve fare waiver and which MAX routes add late trips.',
  sections: [
    { heading: 'Which services are included?', paragraphs: [
      'You can use the offer on MAX, TriMet buses, Portland Streetcar and LIFT. If you head downtown before the waiver begins, budget for the outbound fare even if you expect a free trip home.',
    ] },
    { heading: 'Check the last departure', paragraphs: [
      'The Orange, Blue, Yellow and Green MAX lines get later trips. The Red Line sticks to its usual timetable, so check your final train before deciding how long to stay.',
      'For a ride after midnight, set the trip planner to Jan. 1. On New Year’s Day, expect Sunday service for the streetcar, buses and MAX. WES Commuter Rail has no trips that day.',
    ] },
  ],
};
const audit = { travelerDecision: 'check your final train before deciding how long to stay', tipEvidence: '', decision: 'supported', issue: 'none', field: 'none',
  evidence: ['through the end of service', 'on its regular schedule'] };

module.exports = { trimet, html, copy, audit };
