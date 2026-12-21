export interface TeamRoster {
  name: string;
  shortName: string;
  batters: readonly string[];
  bowlers: readonly string[];
}

export const DEMO_MATCH = {
  id: 'demo',
  title: 'Deccan Comets vs Coastal Waves',
  teamA: 'Deccan Comets',
  teamB: 'Coastal Waves',
  status: 'live',
} as const;

export const TEAM_A_ROSTER: TeamRoster = {
  name: 'Deccan Comets',
  shortName: 'DCC',
  batters: [
    'Aarav Rao',
    'Dev Malhotra',
    'Kabir Nair',
    'Rohan Kulkarni',
    'Vikram Shetty',
    'Siddharth Menon',
    'Pranav Joshi',
    'Nikhil Verma',
    'Tarun Bhatia',
    'Harsh Iyer',
    'Surya Deshmukh',
  ],
  bowlers: [
    'Surya Deshmukh',
    'Harsh Iyer',
    'Tarun Bhatia',
    'Nikhil Verma',
    'Pranav Joshi',
  ],
};

export const TEAM_B_ROSTER: TeamRoster = {
  name: 'Coastal Waves',
  shortName: 'CSW',
  batters: [
    'Kiran Das',
    'Arjun Pillai',
    'Manish Patil',
    'Sameer Chatterjee',
    'Deepak Reddy',
    'Varun Krishnan',
    'Aditya Sen',
    'Gaurav Tiwari',
    'Ritesh Hegde',
    'Kunal Bansal',
    'Mohit Kapoor',
  ],
  bowlers: [
    'Mohit Kapoor',
    'Kunal Bansal',
    'Ritesh Hegde',
    'Gaurav Tiwari',
    'Aditya Sen',
  ],
};

export function getTeamsForInnings(innings: number): {
  batting: TeamRoster;
  bowling: TeamRoster;
} {
  // Innings 1, 3, 5... => Team A bats; Innings 2, 4, 6... => Team B bats
  if (innings % 2 === 1) {
    return { batting: TEAM_A_ROSTER, bowling: TEAM_B_ROSTER };
  }
  return { batting: TEAM_B_ROSTER, bowling: TEAM_A_ROSTER };
}
