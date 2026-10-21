/**
 * ALL clinic-specific content lives in this one file.
 * To onboard a real clinic: copy a preset, edit the values, and add it to CLINICS.
 * Select with env CLINIC=<id> (default "dental") or per request with ?clinic=<id>.
 */

export type Weekday = "sun" | "mon" | "tue" | "wed" | "thu" | "fri" | "sat";
export const WEEKDAYS: Weekday[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

export interface Session {
  start: string; // "HH:MM" 24h, clinic local time (IST)
  end: string; // "HH:MM" 24h, last slot ends here
}

export interface Service {
  id: string;
  name: string;
  nameHi?: string;
  price: string; // human readable, e.g. "₹300" or "₹4,000 – ₹7,000"
  duration?: string;
  keywords: string[]; // lowercase words/phrases patients use (English + Hinglish)
  note?: string;
}

export interface Doctor {
  name: string;
  qualification: string;
  specialty: string;
  days?: string;
}

export interface ClinicConfig {
  id: string;
  name: string;
  shortName: string;
  kind: string; // "Dental clinic", "General physician clinic"
  tagline: string;
  avatarEmoji: string;
  avatarColor: string;
  refPrefix: string; // booking reference prefix, e.g. "SDC"
  address: string;
  area: string;
  city: string;
  landmark: string;
  mapsUrl: string;
  phone: string; // shown to patients for calls / emergencies
  whatsapp: string;
  timezone: "Asia/Kolkata";
  slotMinutes: number;
  hours: Record<Weekday, Session[]>; // empty array = closed
  hoursText: string;
  hoursTextHi: string;
  doctors: Doctor[];
  services: Service[];
  defaultServiceId: string;
  emergencyPolicy: string;
  emergencyPolicyHi: string;
  emergencyKeywords: string[]; // extra clinic-specific urgent phrases (common ones are built in)
  languages: string[];
  parking: string;
  paymentModes: string[];
  insurance: string;
  extraFaqs: { keywords: string[]; answer: string; answerHi?: string }[];
}

const MON_SAT: Session[] = [
  { start: "10:00", end: "14:00" },
  { start: "17:00", end: "21:00" },
];

export const DENTAL: ClinicConfig = {
  id: "dental",
  name: "Sharma Dental Clinic",
  shortName: "Sharma Dental",
  kind: "Dental clinic",
  tagline: "Gentle, modern dental care in Kothrud",
  avatarEmoji: "🦷",
  avatarColor: "#0ea5e9",
  refPrefix: "SDC",
  address: "Shop 4, Shivtirth Complex, Karve Road, near Kothrud Bus Depot, Kothrud, Pune 411038",
  area: "Kothrud",
  city: "Pune",
  landmark: "near Kothrud Bus Depot, opposite the petrol pump",
  mapsUrl: "https://maps.google.com/?q=Sharma+Dental+Clinic+Kothrud+Pune", // TODO: replace with the clinic's real Google Maps link
  phone: "+91 98220 12345",
  whatsapp: "+91 98220 12345",
  timezone: "Asia/Kolkata",
  slotMinutes: 30,
  hours: { sun: [], mon: MON_SAT, tue: MON_SAT, wed: MON_SAT, thu: MON_SAT, fri: MON_SAT, sat: MON_SAT },
  hoursText: "Mon–Sat: 10:00 AM – 2:00 PM and 5:00 PM – 9:00 PM\nSunday: Closed",
  hoursTextHi: "Somvar–Shanivar: subah 10 se dopahar 2 baje, aur shaam 5 se raat 9 baje\nRavivar (Sunday): band",
  doctors: [
    { name: "Dr. Anjali Sharma", qualification: "BDS, MDS (Endodontics)", specialty: "Root canals, fillings & smile makeovers", days: "Mon–Sat" },
    { name: "Dr. Rahul Sharma", qualification: "BDS, MDS (Orthodontics)", specialty: "Braces & aligners, kids' dentistry", days: "Tue, Thu, Sat evenings" },
  ],
  services: [
    { id: "consult", name: "Consultation / Check-up", nameHi: "Consultation / check-up", price: "₹300", duration: "15–20 min", keywords: ["consult", "consultation", "checkup", "check up", "check-up", "dikhana", "dikhana hai", "checking", "pain", "dard", "toothache", "tooth ache", "sensitivity", "sensitive"] },
    { id: "cleaning", name: "Teeth Cleaning (Scaling & Polishing)", nameHi: "Daant ki safai (scaling)", price: "₹800 – ₹1,500", duration: "30–45 min", keywords: ["clean", "cleaning", "scaling", "polish", "safai", "tartar", "plaque", "stain", "yellow"] },
    { id: "filling", name: "Tooth Filling", nameHi: "Filling", price: "₹800 – ₹2,000 per tooth", duration: "30–45 min", keywords: ["filling", "fillings", "cavity", "cavities", "keeda", "kida", "hole"] },
    { id: "rct", name: "Root Canal Treatment (RCT)", nameHi: "Root canal (RCT)", price: "₹4,000 – ₹7,000 per tooth (crown extra: ₹3,000 – ₹12,000)", duration: "2–3 sittings", keywords: ["root canal", "rct", "root-canal", "rootcanal", "nerve"] },
    { id: "braces", name: "Braces / Aligners Consultation", nameHi: "Braces consultation", price: "₹500 consult (braces from ₹30,000; aligners from ₹80,000)", duration: "30 min", keywords: ["braces", "brace", "aligner", "aligners", "invisalign", "crooked", "teedhe", "tede", "gap", "orthodontic"] },
    { id: "whitening", name: "Teeth Whitening", nameHi: "Teeth whitening", price: "₹5,000 – ₹12,000", duration: "60 min", keywords: ["whitening", "whiten", "white", "bleach", "safed", "brighter"] },
    { id: "extraction", name: "Tooth Extraction", nameHi: "Daant nikalna (extraction)", price: "₹800 – ₹3,000 (wisdom tooth ₹3,000 – ₹6,000)", duration: "30–45 min", keywords: ["extraction", "extract", "remove tooth", "pull tooth", "wisdom", "akkal", "nikalna", "nikalwana", "ukhad"] },
    { id: "kids", name: "Kids' Dental Check-up", nameHi: "Bachchon ka dental check-up", price: "₹300", duration: "20 min", keywords: ["kid", "kids", "child", "children", "baby", "bachcha", "bachche", "beta", "beti", "son", "daughter"] },
  ],
  defaultServiceId: "consult",
  emergencyPolicy:
    "For dental emergencies (severe pain, swelling, bleeding, injury) please CALL us right away on +91 98220 12345 — the doctor will try to see you the same day, even between sessions. After 9 PM or on Sunday, the doctor's on-call line is the same number. If there is difficulty breathing, heavy bleeding that won't stop, or a head/face injury, go to the nearest hospital emergency or call 108.",
  emergencyPolicyHi:
    "Emergency (tez dard, sujan, khoon, chot) ho to turant +91 98220 12345 par call kijiye — doctor same day dekhne ki koshish karenge. Saans lene mein dikkat, khoon na ruk raha ho ya sir/chehre par chot ho to nazdeeki hospital emergency jaayiye ya 108 call kijiye.",
  emergencyKeywords: ["broken tooth", "tooth broke", "knocked out", "tooth fell", "daant toot", "toot gaya", "jaw swelling", "face swelling", "abscess", "pus"],
  languages: ["English", "Hindi", "Marathi"],
  parking: "Free 2-wheeler parking in front of the clinic; car parking available in the Shivtirth Complex basement (first 1 hour free).",
  paymentModes: ["UPI (GPay / PhonePe / Paytm)", "Cash", "Debit & credit cards", "No-cost EMI on braces, aligners & implants (above ₹20,000)"],
  insurance: "We don't do cashless insurance, but we give a detailed bill and treatment report you can submit for reimbursement.",
  extraFaqs: [
    { keywords: ["implant", "implants", "dentures", "denture", "battisi"], answer: "Yes, we do dental implants (from ₹25,000 per tooth) and dentures (from ₹8,000). A consultation (₹300) is needed first so the doctor can check bone health and give an exact quote.", answerHi: "Haan, implants (₹25,000 per tooth se) aur dentures (₹8,000 se) available hain. Pehle consultation (₹300) zaroori hai, phir doctor exact quote denge." },
    { keywords: ["x-ray", "xray", "x ray", "rvg", "opg"], answer: "Digital X-ray (RVG) is available in-clinic: ₹200 per X-ray. Full-mouth OPG is done at a partner lab nearby (~₹400).", answerHi: "Clinic mein digital X-ray (RVG) hota hai: ₹200 per X-ray. Full-mouth OPG paas ke partner lab mein (~₹400)." },
    { keywords: ["wheelchair", "lift", "elevator", "senior", "ground floor"], answer: "The clinic is on the ground floor with a ramp, so it's wheelchair and senior-citizen friendly.", answerHi: "Clinic ground floor par hai, ramp bhi hai — wheelchair aur senior citizens ke liye aasaan." },
  ],
};

const GP_WEEKDAY: Session[] = [
  { start: "09:00", end: "13:00" },
  { start: "18:00", end: "21:30" },
];

export const GENERAL: ClinicConfig = {
  id: "general",
  name: "City Care Clinic",
  shortName: "City Care",
  kind: "General physician clinic",
  tagline: "Your family doctor in Kothrud",
  avatarEmoji: "🩺",
  avatarColor: "#16a34a",
  refPrefix: "CCC",
  address: "1st Floor, Mayur Colony Corner, Paud Road, Kothrud, Pune 411038",
  area: "Kothrud",
  city: "Pune",
  landmark: "above Apollo Pharmacy, Paud Road",
  mapsUrl: "https://maps.google.com/?q=City+Care+Clinic+Kothrud+Pune", // TODO: replace with the clinic's real Google Maps link
  phone: "+91 98230 67890",
  whatsapp: "+91 98230 67890",
  timezone: "Asia/Kolkata",
  slotMinutes: 30,
  hours: {
    sun: [{ start: "10:00", end: "13:00" }],
    mon: GP_WEEKDAY, tue: GP_WEEKDAY, wed: GP_WEEKDAY, thu: GP_WEEKDAY, fri: GP_WEEKDAY, sat: GP_WEEKDAY,
  },
  hoursText: "Mon–Sat: 9:00 AM – 1:00 PM and 6:00 PM – 9:30 PM\nSunday: 10:00 AM – 1:00 PM (morning only)",
  hoursTextHi: "Somvar–Shanivar: subah 9 se dopahar 1 baje, aur shaam 6 se raat 9:30 baje\nRavivar: sirf subah 10 se 1 baje",
  doctors: [
    { name: "Dr. Meera Kulkarni", qualification: "MBBS, MD (General Medicine)", specialty: "Family physician — fever, infections, BP, diabetes, thyroid", days: "Mon–Sat" },
    { name: "Dr. Sameer Joshi", qualification: "MBBS, DCH", specialty: "Children's health & vaccinations", days: "Mon, Wed, Fri evenings & Sunday" },
  ],
  services: [
    { id: "consult", name: "Doctor Consultation", nameHi: "Doctor consultation", price: "₹500 (follow-up within 7 days: ₹250)", duration: "15 min", keywords: ["consult", "consultation", "checkup", "check up", "dikhana", "fever", "bukhar", "cold", "cough", "khansi", "sardi", "pain", "dard", "infection", "bp", "sugar", "diabetes", "thyroid", "weakness", "vomiting", "loose motion"] },
    { id: "child", name: "Child Consultation", nameHi: "Bachchon ke doctor", price: "₹500", duration: "15 min", keywords: ["child", "kid", "kids", "baby", "bachcha", "bachche", "son", "daughter", "paediatric", "pediatric"] },
    { id: "vaccine", name: "Vaccination", nameHi: "Teeka / vaccination", price: "₹300 + vaccine cost", duration: "10 min", keywords: ["vaccine", "vaccination", "teeka", "tika", "injection", "flu shot", "booster"] },
    { id: "healthcheck", name: "Full Body Health Check-up", nameHi: "Full body check-up", price: "₹1,999 (60+ tests, report in 24 hrs)", duration: "30 min (fasting)", keywords: ["full body", "health check", "health checkup", "blood test", "test", "lab", "report"] },
    { id: "ecg", name: "ECG", nameHi: "ECG", price: "₹400", duration: "10 min", keywords: ["ecg", "ekg", "heart test"] },
    { id: "certificate", name: "Medical / Fitness Certificate", nameHi: "Medical certificate", price: "₹300", duration: "10 min", keywords: ["certificate", "fitness certificate", "medical certificate", "sick note"] },
  ],
  defaultServiceId: "consult",
  emergencyPolicy:
    "For urgent problems please CALL us on +91 98230 67890. For chest pain, breathlessness, unconsciousness, stroke signs, or serious injury, call 108 (ambulance) or go straight to the nearest hospital emergency — don't wait for an appointment.",
  emergencyPolicyHi:
    "Urgent problem ho to +91 98230 67890 par call kijiye. Seene mein dard, saans ki dikkat, behoshi, ya gambhir chot ho to turant 108 (ambulance) call kijiye ya nazdeeki hospital emergency jaayiye.",
  emergencyKeywords: ["high fever", "tez bukhar", "fits", "seizure", "convulsion", "fainted", "unconscious", "behosh", "chest pain", "seene mein dard", "breathing", "saans", "stroke", "paralysis"],
  languages: ["English", "Hindi", "Marathi"],
  parking: "Street parking on Paud Road; paid parking at the Mayur Colony lot (2 min walk).",
  paymentModes: ["UPI (GPay / PhonePe / Paytm)", "Cash", "Debit & credit cards"],
  insurance: "We give itemised bills for reimbursement claims; cashless insurance is not available at the clinic.",
  extraFaqs: [
    { keywords: ["home visit", "ghar", "house call"], answer: "Home visits are available for senior citizens within Kothrud (₹1,200) — please call the clinic to arrange.", answerHi: "Kothrud mein senior citizens ke liye home visit (₹1,200) available hai — please clinic ko call kijiye." },
    { keywords: ["pharmacy", "medicine shop", "chemist"], answer: "Apollo Pharmacy is right below the clinic.", answerHi: "Apollo Pharmacy clinic ke bilkul neeche hai." },
  ],
};

export const CLINICS: Record<string, ClinicConfig> = { dental: DENTAL, general: GENERAL };

export const DEFAULT_CLINIC_ID = CLINICS[(process.env.CLINIC ?? "").trim().toLowerCase()] ? (process.env.CLINIC as string).trim().toLowerCase() : "dental";

/** Resolves a clinic id from a query param / env, falling back to the default preset. */
export function getClinic(id?: unknown): ClinicConfig {
  const key = typeof id === "string" ? id.trim().toLowerCase() : "";
  return CLINICS[key] ?? CLINICS[DEFAULT_CLINIC_ID];
}

/** Public subset sent to the browser (for headers, landing page etc.). */
export function publicClinic(c: ClinicConfig) {
  return {
    id: c.id, name: c.name, shortName: c.shortName, kind: c.kind, tagline: c.tagline, avatarEmoji: c.avatarEmoji,
    avatarColor: c.avatarColor, area: c.area, city: c.city, phone: c.phone, hoursText: c.hoursText,
  };
}
