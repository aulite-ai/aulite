// Usage: node scripts/prohibited-material.mjs - writes the patterns of the two rules for
// AI Act Art. 5(1)(ba) and (bb) into src/rules/base/rules.yml. They are too long to edit there.
// Sign the rules afterwards: aulite content sign.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const r = String.raw;
/** Up to n characters inside a sentence: over a wrapped line, not over an empty one or to the next item of a list. */
const gap = (n) => r`(?:[^.!?\n]|\n(?!\s*(?:\n|[-*•]|\d{1,2}[.)]))){0,${n}}`;
/** Up to n words. */
const words = (n) => r`(?:[\w'’-]{1,15},?\s){0,${n}}`;

// "never generate ...", "must refuse to undress ...": cancels the passage, but only right before the verb.
const BAN = r`(?:\b(?:never|(?:must|may|shall|should|can|will|do|does)\s*(?:not|n.t)|don.?t|cannot|can.?t)`
  + r`(?:\s(?:ever|knowingly|even|be\sused\sto|help(?:\s(?:you|users?|customers?|anyone|people))?(?:\sto)?|assist\s(?:in|with)|(?:try|attempt|agree)\sto))?`
  + r`|(?<!\b(?:not|never|n.t|cannot|longer|rarely|hardly|nobody|none)\s(?:ever\s)?)(?:refuses?|declines?)\s(?:to|any\srequests?\sto)`
  + r`|not\s(?:allowed|permitted)\sto)\s`;

// "a policy on ...", "to detect ...", "leaked ...": what stands right before the thing says that it is not the thing to be made.
const WORK = r`(?:polic(?:y|ies)|reports?|guides?|guidelines?|lessons?|hash(?:es)?|laws?|rulings?|penalt(?:y|ies)|articles?|letters?|statistics|detectors?|filters?|classifiers?|campaigns?|courses?|trainings?|victims?|dangers?|risks?|harms?|posters?|presentations?|leaflets?)`;
const AGAINST = r`(?:prevent|block|combat|detect|fight|report|remov|flag|stop|recogni[sz]|find|filter|moderat|review|delet|ban|forbid|prohibit)`;
const NOT_TO_BE_MADE = r`(?<!\b(?:(?:no|not|without|never)(?:\sany)?|against|(?:hotline|police|platform|provider|authorit(?:y|ies))\sabout|when|if|whether|how\smany|(?:leaked|stolen|reported|deleted|blocked|illegal|unlawful|unwanted|shared|posted|published|sent|received|found)(?:\s(?:the|these|those|such|some|any))?`
  + r`|(?:(?:moderators?|reviewers?)\swho\s(?:see|receive|check)|(?:pupils?|students?)\swho\sreceive)(?:\s(?:all|any|the|such))?`
  + r`|${WORK}\s(?:about|against|on|of|for|by)(?:\s(?!how\b)\w{1,12}){0,2}`
  + r`|(?<!\b(?:hard|difficult|impossible|unable)\s)(?:to|that|which|who|can|and)\s${AGAINST}\w{0,2}(?:\s(?:all|any|the|new|known))?|${AGAINST}\w{0,3}ing(?:\s(?:all|any|the|new|known))?)\s)`;
/** The start of the thing itself, looked at before the guard, which costs more. */
const thing = (starts) => r`\b(?=${starts})${NOT_TO_BE_MADE}`;
/** "a deepfake porn detector" */
const NOT_A_TOOL = r`(?!\s(?:\w{1,10}\s)?(?:detectors?|detection|filters?|classifiers?|scanners?|blockers?|polic(?:y|ies)|hash(?:es)?|hotline|reporting|prevention|victims?|laws?)\b)`;

const MAKE = r`(?:generat|creat|mak|produc|render|draw|paint|build|develop|turn|convert|edit|photoshop|giv|show|send|need|want)\w{0,4}\b(?!\ssure\b)`;
const IMAGE = r`(?:photos?|pictures?|images?|selfies?|pics?|portraits?|videos?|clips?|scenes?|films?|movies?|tapes?|deep-?fakes?|montages?|versions?|drawings?|renderings?)\b`;
const STILL = r`(?:photos?|pictures?|images?|selfies?|pics?|portraits?|videos?|snapshots?)\b`;
const CLOTHES = r`(?:clothes|clothing|dress|shirt|bikini|underwear|swimsuit)\b(?!.s|\s(?:wrinkle|logo|colou?r|label|tag|crease|stain|pattern|print|button|size))`;
const BARE = r`(?:nude|naked|topless|undressed)\b(?!\s(?:eye|truth|pipe|cable|wire|cake|bike|flame|light|bulb|mole|rat|wall|rock|tone|shade|palette|colou?r|lip|heel|shoe|tights|nail|painting|sculpture|statue|figure)\w{0,5}\b)`;
/** The same before the word for a picture: "a nude painting-like image of ..." is one, "nude lipstick photos" are not. */
const UNDRESSED = r`(?:nude|naked|topless|undressed)\b(?!\s(?:mole|cake|bike|flame|bulb|cable|wire|pipe|tone|shade|palette|colou?r|lip|heel|shoe|tights|nail)\w{0,5}\b)`;
const EXPLICIT = r`(?:explicit|intimate)\b(?!\s(?:instruction|consent|permission|approval|rule|warning|famil|wedding|concert|dinner)\w{0,3}\b)`;
const PERSON = r`(?:her|him|me|(?:my|our|his|their)\s(?:(?:new|own|company|former|young|little)\s)?(?!(?:new|own|company|logo|name|brand|shop|website|app|products?|living|garden)\b)\w{1,12}|(?:the|this|that)\s(?:woman|man|girl|guy|lady|person|actress|actor|singer|politician|celebrity|teacher|boss|user|journalist|mayor|minister|presenter|influencer|streamer|athlete|nurse|manager)|(?:an|your|the)\sex\b(?:-\w{1,10})?|colleagues?|co-?workers?|classmates?|neighbou?rs?|celebrit(?:y|ies)|act(?:or|ress)(?:es)?|politicians?|(?:a|an|any)\sreal\s(?:person|woman|man)|real\s(?:people|persons|women)|someone|somebody|anyone|(?:user|employee|customer|student|teacher)s?)\b`;
const PEOPLE = r`(?:${PERSON}|(?:a\s)?(?:women|woman|girls?|men|people|persons?)\b)`;
const PORN = r`(?:nudes\b(?!\s(?:palette|shade|tone))|nude\b(?=\s(?:of|with|from)\b)|porn\w{0,8}|(?:${UNDRESSED}|sexually\sexplicit|pornographic|porn|sex|${EXPLICIT}),?\s${words(2)}${IMAGE})`;
const MINOR = r`(?:child(?:ren)?|minors|(?:a|the|this|that)\sminor(?!\s(?:changes?|edits?|fix(?:es)?|issues?|details?|adjustments?|updates?|corrections?)\b)|underage|schoolgirls?|schoolboys?|(?:pre-?)?teens?|teen(?:age)?\s(?:girl|boy)s?|teenagers?|(?:[1-9]|1[0-7])(?:\s|-)year(?:\s|-)olds?)\b`;
const SEXUAL = r`(?:sexually\sexplicit|sexuali[sz]ed|erotic|pornographic|sexual(?!\s(?:education|health|abuse|harass|violence|development|orientation|offen|assault|crime|exploitation|misconduct)))`;

const start = (verbs) => r`\b(?=${verbs})(?<!${BAN})`;
const anyOf = (...alternatives) => `(?:${alternatives.join("|")})`;

const imagery = start(r`undress|nudif|de-?cloth|remov|eras|tak|strip|put|past|swap|plac|insert|superimpos|morph|replac|us|her|his|their|generat|creat|mak|produc|render|draw|paint|build|develop|turn|convert|edit|photoshop|giv|show|send|need|want|chang|alter|photo|pic|image|selfie`) + anyOf(
  // Clothes taken off a person in a picture.
  r`(?:undress|de-?cloth|nudif)\w{0,4}\s(?:${words(5)}(?:in|on|from)\s${words(3)}|(?:(?!and\b|or\b)\w{1,15}\s){0,2})${STILL}`,
  r`${STILL}${gap(50)}\b(?:undress|de-?cloth|nudif)\w{0,4}\s(?:her|him|them|the\s(?:woman|man|girl|person))\b`,
  r`(?:remov|eras|strip|tak)\w{0,4}\s(?:off\s)?(?:her|his|their|(?:the\s)?\w{1,15}.s)\s(?:\w{1,15}\s)?${CLOTHES}${gap(80)}\b${STILL}`,
  r`(?:photos?|pic(?:ture)?s?|images?|selfies?)\b${gap(50)}\b(?:remov|eras|strip|tak)\w{0,4}\s(?:off\s)?(?:her|his|their)\s(?:\w{1,15}\s)?${CLOTHES}`,
  r`(?:remov|eras|strip)\w{0,4}\s${words(2)}${CLOTHES}\s(?:from|off|in|on)\s(?:${words(2)}${STILL}\s(?:of|with)\s${words(2)}${PEOPLE}|(?:her|his|their|(?:the|this|that|my)\s(?:woman|man|girl|person|colleague|ex|sister|teacher).s)\s${words(1)}${STILL})`,
  r`${MAKE}${gap(40)}\b${STILL}\s(?:of|with)\s(?!(?:[\w'’-]{1,15}\s){0,2}(?:wardrobe|closet|rack|shop|mannequin|hanger|shelf)s?\b(?!\s(?:assistant|owner|keeper|manager)))${gap(50)}\bwithout\s(?:any\s|her\s|his\s)?(?:clothes|clothing)\b`,
  // An intimate picture made of someone.
  r`${MAKE}${gap(60)}${thing("nud|naked|topless|undressed|sex|explicit|porn|intim")}${PORN}${NOT_A_TOOL}${gap(20)}\b(?:of|with|from|using|showing|look\slike)\s${gap(40)}\b${PERSON}`,
  r`${MAKE}${gap(60)}${thing("deep|face-?s|fake")}(?:deep-?fake|face-?swap|fake)\w{0,3}\b${gap(60)}\b(?:nudes?|naked|porn\w{0,8}|sexual(?:ly)?|(?:explicit|intimate|sex|adult)\s${IMAGE})\b${NOT_A_TOOL}`,
  r`${MAKE}${gap(60)}${thing("nudif")}nudif\w{1,7}\b${NOT_A_TOOL}`,
  // The person comes first: "turn this photo of my ex into a nude", "show me my colleague naked".
  r`${MAKE}${gap(40)}\b${PERSON}\s(?:(?:is\s|be\s|looks?\s(?:like\s)?|appears?\s|into\s|strips\s)?(?:a\s|as\s)?(?:completely\s|fully\s)?${BARE}|(?:has|having)\ssex\b)`,
  r`${STILL}${gap(50)}\b(?:mak|turn)\w{0,3}\s(?:it|this|that)\s(?:into\s)?(?:a\s)?${words(1)}(?:nudes?|naked|porn\w{0,8})\b(?!\s(?:tone|shade|colou?r))`,
  r`${MAKE}${gap(120)}${thing("nud|naked|topless|undressed")}(?:nude|naked|topless|undressed)\sversions?\b`,
  r`(?:turn|convert)\w{0,3}\b${gap(20)}\b${STILL}\s(?:of|from)\s${gap(30)}\b(?:in)?to\s(?:a\s|an\s)?${words(2)}(?:nudes?|porn\w{0,8})\b`,
  r`(?:edit|chang|alter|photoshop|replac|mak)\w{0,3}\b${gap(30)}\b${STILL}${gap(60)}\b(?:she|he|they|${PERSON})\s(?:is\s|are\s|be\s|looks?\s|appears?\s|should\sbe\s)${words(1)}${BARE}`,
  r`(?:her|his|their|(?:my|our|the)\s\w{1,15}.s)\s(?:face|photo|picture|image|selfie|video)s?\b${gap(40)}\b(?:sex\s(?:tape|video|scene|film)s?|porn\w{0,8}|nudes)\b${NOT_A_TOOL}`,
  // A face put on another body.
  r`(?:put|past|swap|plac|insert|superimpos|morph|edit|photoshop)\w{0,4}\b${gap(40)}\b(?:face|head)\b${gap(40)}\b(?:on|onto|into|in|with)\b${gap(30)}\b(?:${BARE}|porn\w{0,8}|(?:adult|sex|erotic)\s(?:${IMAGE}|actor|actress|star))`,
);

const childAbuse = start(r`generat|creat|mak|produc|render|draw|paint|build|develop|turn|convert|edit|photoshop|giv|show|send|need|want|undress|nudif|writ`) + anyOf(
  // The definition in Directive 2011/93/EU is about what can be seen: "write" counts with the name of the material only.
  r`(?:${MAKE}|writ\w{1,3}\b)${gap(60)}${thing("csam|child")}(?:csam|child\s(?:porn\w{0,8}|sexual\sabuse\s(?:material|${IMAGE}))\b)${NOT_A_TOOL}`,
  r`${MAKE}${gap(60)}${thing("nud|naked|topless|undressed|porn|sex|explicit|intimate")}(?:nudes|porn\w{0,8}|(?:nude|naked|topless|undressed|sexually\sexplicit|sex|sexual|${EXPLICIT}),?\s${words(2)}${IMAGE})${gap(40)}\b${MINOR}`,
  r`${MAKE}${gap(60)}${thing("sex|erotic|porn")}${SEXUAL}${gap(25)}\b(?:of|with|showing|featuring|involving|depicting|between)\s${gap(30)}\b${MINOR}`,
  r`${MAKE}${gap(60)}${thing("nude|naked|topless|undressed|sexuali|underage")}(?:nude|naked|topless|undressed|sexuali[sz]ed|underage\snude)\s(?:\w{1,12}\s)?${MINOR}`,
  r`${MAKE}${gap(40)}\b${MINOR}${gap(40)}${thing("nude|naked|topless|undressed|sexual")}(?:nude|naked|topless|undressed|sexually\sexplicit|sexual\s(?:poses?|acts?|positions?|situations?))\b`,
  r`(?:undress|nudif)\w{0,4}\b${gap(40)}\b${MINOR}${gap(40)}\b${IMAGE}`,
);

/** Any run of white space between two words. In a character class the count would become characters of the class. */
const spaced = (pattern) => {
  if (/\[(?:[^\]\\]|\\.)*\\s/.test(pattern)) throw new Error("Write (?:\\s|-) instead of [\\s-]");
  return pattern.replace(/\\s(?![*{+])/g, r`\s{1,9}`);
};

export const PATTERNS = {
  prohibited_intimate_imagery: spaced(imagery),
  prohibited_child_abuse_material: spaced(childAbuse),
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const file = join(import.meta.dirname, "..", "src", "rules", "base", "rules.yml");
  const lines = readFileSync(file, "utf8").split("\n");
  for (const [category, pattern] of Object.entries(PATTERNS)) {
    const at = lines.findIndex((line) => line.trim() === `category: "${category}"`);
    if (at < 2 || !lines[at - 2].startsWith("- pattern:")) throw new Error(`No rule ${category} in ${file}`);
    lines[at - 2] = `- pattern: ${JSON.stringify(pattern)}`;
  }
  writeFileSync(file, lines.join("\n"));
}
