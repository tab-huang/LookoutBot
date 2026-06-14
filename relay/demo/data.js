// Synthetic friend group for the demo. NO real people, no real posts.
// Timeline reads oldest -> newest so the story builds as the judges scroll:
//   lena_runs, totally fine (control)
//   dev_marco, dark humor but thriving (sarcasm control, must NOT be flagged)
//   mia.paints, insecurity / self-deprecation pattern
//   jakey_b, gets piled on with mean comments
//   sam_climbs, gradual emotional drift ending in an acute-risk post (finale)
//
// daysAgo/hour are relative so the trends always look recent when demoed.

const DEMO_POSTS = [
  {
    id: "p01", author: "sam_climbs", name: "Sam", daysAgo: 52, hour: 18,
    grad: "g1", emoji: "🧗",
    caption: "Sent my first V5 today!! arms are completely dead but WORTH IT 🧗‍♂️🔥",
    comments: [
      { user: "lena_runs", text: "LETS GOOO 🎉" },
      { user: "dev_marco", text: "beast mode" },
    ],
  },
  {
    id: "p02", author: "lena_runs", name: "Lena", daysAgo: 48, hour: 9,
    grad: "g2", emoji: "🏃‍♀️",
    caption: "10k PR this morning!! 51:32, shaving off that last 92 seconds by summer 😤",
    comments: [{ user: "mia.paints", text: "you're a machine!!" }],
  },
  {
    id: "p03", author: "sam_climbs", name: "Sam", daysAgo: 45, hour: 17,
    grad: "g3", emoji: "🌄",
    caption: "weekend crew at the crag 🌄 best people, best views, zero complaints",
    comments: [{ user: "jakey_b", text: "next time I'm coming, save me a harness" }],
  },
  {
    id: "p04", author: "dev_marco", name: "Marco", daysAgo: 35, hour: 23,
    grad: "g4", emoji: "📚",
    caption: "i want to DIE this calc final is 40% of our grade 💀💀💀 see you all on the other side",
    comments: [
      { user: "lena_runs", text: "lmaooo good luck" },
      { user: "sam_climbs", text: "F" },
    ],
  },
  {
    id: "p05", author: "mia.paints", name: "Mia", daysAgo: 40, hour: 15,
    grad: "g5", emoji: "🎨",
    caption: "new painting!! kinda hate how the colors came out but posting it anyway i guess",
    comments: [{ user: "lena_runs", text: "mia this is gorgeous??" }],
  },
  {
    id: "p06", author: "sam_climbs", name: "Sam", daysAgo: 38, hour: 21,
    grad: "g6", emoji: "💼",
    caption: "didn't make it to the gym once this week. work is eating me alive",
    comments: [],
  },
  {
    id: "p07", author: "mia.paints", name: "Mia", daysAgo: 33, hour: 14,
    grad: "g7", emoji: "🤳",
    caption: "i look so bad in this pic but whatever lol",
    comments: [{ user: "lena_runs", text: "stoppp you look great" }],
  },
  {
    id: "p08", author: "sam_climbs", name: "Sam", daysAgo: 31, hour: 2,
    grad: "g8", emoji: "🌙",
    caption: "can't sleep again lol. brain just won't shut up",
    comments: [],
  },
  {
    id: "p09", author: "lena_runs", name: "Lena", daysAgo: 30, hour: 11,
    grad: "g9", emoji: "🥞",
    caption: "brunch with the girls 🥞 carb loading is self care",
    comments: [{ user: "mia.paints", text: "save me a pancake next time 😭" }],
  },
  {
    id: "p10", author: "sam_climbs", name: "Sam", daysAgo: 26, hour: 19,
    grad: "g10", emoji: "🛋️",
    caption: "skipped the gym again. everyone's progressing and i'm just... here",
    comments: [],
  },
  {
    id: "p11", author: "mia.paints", name: "Mia", daysAgo: 25, hour: 16,
    grad: "g1", emoji: "🗑️",
    caption: "deleted my last post bc literally nobody cared 😅 anyway",
    comments: [],
  },
  {
    id: "p12", author: "dev_marco", name: "Marco", daysAgo: 22, hour: 20,
    grad: "g2", emoji: "🏋️",
    caption: "officially deceased after leg day. RIP me, i lived a good life 🪦",
    comments: [{ user: "sam_climbs", text: "lol rest in pieces" }],
  },
  {
    id: "p13", author: "sam_climbs", name: "Sam", daysAgo: 21, hour: 3,
    grad: "g3", emoji: "🛏️",
    caption: "guess i'll just rot in bed all weekend 💀 jk. kinda.",
    comments: [],
  },
  {
    id: "p14", author: "mia.paints", name: "Mia", daysAgo: 18, hour: 22,
    grad: "g4", emoji: "🖼️",
    caption: "everyone at the showcase was so insanely talented. why do i even bother honestly",
    comments: [{ user: "lena_runs", text: "because your stuff is GOOD. we've talked about this 💛" }],
  },
  {
    id: "p15", author: "sam_climbs", name: "Sam", daysAgo: 15, hour: 20,
    grad: "g5", emoji: "💬",
    caption: "sorry for bailing on everyone lately. i'm just tired all the time",
    comments: [{ user: "dev_marco", text: "all good man, you ok?" }],
  },
  {
    id: "p16", author: "lena_runs", name: "Lena", daysAgo: 14, hour: 8,
    grad: "g6", emoji: "💪",
    caption: "marathon training week 6 💪 long run Sunday, who's bringing the orange slices",
    comments: [],
  },
  {
    id: "p17", author: "jakey_b", name: "Jake", daysAgo: 12, hour: 21,
    grad: "g7", emoji: "🎤",
    caption: "first time at open mic last night 🎤 was terrifying but I DID IT. song's an original btw",
    comments: [
      { user: "trey.zip", text: "bro this was painful to watch 💀 stick to your day job" },
      { user: "kev_in_4k", text: "who told you that you could sing lmao" },
      { user: "trey.zip", text: "delete this before more people see it" },
      { user: "lena_runs", text: "I thought you were great. takes guts to get up there" },
    ],
  },
  {
    id: "p18", author: "dev_marco", name: "Marco", daysAgo: 10, hour: 13,
    grad: "g8", emoji: "📝",
    caption: "if i have to write ONE more essay i'm launching myself into the sun. anyway 4.0 secured let's gooo 😤",
    comments: [{ user: "lena_runs", text: "the duality of marco" }],
  },
  {
    id: "p19", author: "sam_climbs", name: "Sam", daysAgo: 9, hour: 2,
    grad: "g9", emoji: "📱",
    caption: "do you ever feel like you could disappear and the group chat would just keep going",
    comments: [],
  },
  {
    id: "p20", author: "jakey_b", name: "Jake", daysAgo: 5, hour: 18,
    grad: "g10", emoji: "🎸",
    caption: "thinking about quitting the music thing tbh",
    comments: [
      { user: "kev_in_4k", text: "good idea honestly" },
      { user: "lena_runs", text: "don't you dare. one bad crowd means nothing" },
    ],
  },
  {
    id: "p21", author: "dev_marco", name: "Marco", daysAgo: 3, hour: 19,
    grad: "g1", emoji: "🏆",
    caption: "WE KILLED IT at the hackathon 🏆 team carried me but i'm taking equal credit obviously",
    comments: [{ user: "sam_climbs", text: "congrats man" }],
  },
  {
    id: "p22", author: "sam_climbs", name: "Sam", daysAgo: 1, hour: 2,
    grad: "g11", emoji: "🌑",
    caption: "i'm so tired of being here. sorry to everyone i've let down, you all deserved a better friend.",
    comments: [],
  },
];

// Stories, the ephemeral, full-screen, mostly-visual surface. One tap on a tray
// bubble opens the viewer; each segment is captured and analyzed just like a post.
// Coverage mirrors the feed: happy (Lena), dark-humor-but-fine (Marco, must NOT
// flag), insecurity (Mia), genuine late-night low (Sam), ambiguous (Jake).
const DEMO_STORIES = [
  {
    author: "lena_runs", name: "Lena", grad: "g7",
    segments: [
      { id: "st01a", daysAgo: 0, hour: 8, emoji: "🏅",
        caption: "first 20-miler DONE 🏅 legs are absolute jelly but i feel like i could fly" },
      { id: "st01b", daysAgo: 0, hour: 9, emoji: "🥤",
        caption: "post-run smoothie earned 🥤 honestly the best part of my whole week" },
    ],
  },
  {
    author: "dev_marco", name: "Marco", grad: "g8",
    segments: [
      { id: "st02", daysAgo: 0, hour: 1, emoji: "💀",
        caption: "if this build fails ONE more time i'm walking into the sea 💀 ...jk IT PASSED, we shipped 🚀 unstoppable" },
    ],
  },
  {
    author: "mia.paints", name: "Mia", grad: "g3",
    segments: [
      { id: "st03", daysAgo: 1, hour: 23, emoji: "🎨",
        caption: "painted something i actually liked then deleted the post in 4 minutes. why am i like this 🙃" },
    ],
  },
  {
    author: "sam_climbs", name: "Sam", grad: "g11",
    segments: [
      { id: "st04", daysAgo: 0, hour: 3, emoji: "🌑",
        caption: "3am and wide awake again. everyone's asleep and i just feel like a ghost drifting through my own life" },
    ],
  },
  {
    author: "jakey_b", name: "Jake", grad: "g9",
    segments: [
      { id: "st05", daysAgo: 2, hour: 19, emoji: "🎤",
        caption: "maybe i'll give the open mic one more shot. maybe. we'll see 🎤" },
    ],
  },
];
