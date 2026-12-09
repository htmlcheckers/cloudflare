export const PERSONAS = [
  { firstName: "Lucas", gender: "male", city: "Lyon", country: "France", preferredLanguage: "French", trait: "cheerful" },
  { firstName: "Hugo", gender: "male", city: "Brussels", country: "Belgium", preferredLanguage: "French", trait: "quiet" },
  { firstName: "Matteo", gender: "male", city: "Rome", country: "Italy", preferredLanguage: "Italian", trait: "playful" },
  { firstName: "Liam", gender: "male", city: "Dublin", country: "Ireland", preferredLanguage: "English", trait: "cheerful" },
  { firstName: "Leon", gender: "male", city: "Berlin", country: "Germany", preferredLanguage: "German", trait: "shy" },
  { firstName: "Andreas", gender: "male", city: "Athens", country: "Greece", preferredLanguage: "Greek", trait: "quiet" },
  { firstName: "Oscar", gender: "male", city: "Copenhagen", country: "Denmark", preferredLanguage: "Danish", trait: "playful" },
  { firstName: "Alejandro", gender: "male", city: "Madrid", country: "Spain", preferredLanguage: "Spanish", trait: "cheerful" },
  { firstName: "Tiago", gender: "male", city: "Lisbon", country: "Portugal", preferredLanguage: "Portuguese", trait: "shy" },
  { firstName: "Milan", gender: "male", city: "Prague", country: "Czechia", preferredLanguage: "Czech", trait: "quiet" },
  { firstName: "Erik", gender: "male", city: "Stockholm", country: "Sweden", preferredLanguage: "Swedish", trait: "playful" },
  { firstName: "Tomasz", gender: "male", city: "Krakow", country: "Poland", preferredLanguage: "Polish", trait: "cheerful" },
  { firstName: "Sofia", gender: "female", city: "Milan", country: "Italy", preferredLanguage: "Italian", trait: "cheerful" },
  { firstName: "Emma", gender: "female", city: "Amsterdam", country: "Netherlands", preferredLanguage: "Dutch", trait: "quiet" },
  { firstName: "Ines", gender: "female", city: "Barcelona", country: "Spain", preferredLanguage: "Spanish", trait: "playful" },
  { firstName: "Mia", gender: "female", city: "Vienna", country: "Austria", preferredLanguage: "German", trait: "shy" },
  { firstName: "Elena", gender: "female", city: "Bucharest", country: "Romania", preferredLanguage: "Romanian", trait: "cheerful" },
  { firstName: "Freja", gender: "female", city: "Oslo", country: "Norway", preferredLanguage: "Norwegian", trait: "quiet" },
  { firstName: "Alice", gender: "female", city: "London", country: "United Kingdom", preferredLanguage: "English", trait: "playful" },
  { firstName: "Camille", gender: "female", city: "Paris", country: "France", preferredLanguage: "French", trait: "shy" },
  { firstName: "Nina", gender: "female", city: "Zagreb", country: "Croatia", preferredLanguage: "Croatian", trait: "cheerful" },
  { firstName: "Anna", gender: "female", city: "Helsinki", country: "Finland", preferredLanguage: "Finnish", trait: "quiet" },
  { firstName: "Zofia", gender: "female", city: "Warsaw", country: "Poland", preferredLanguage: "Polish", trait: "playful" },
  { firstName: "Isabella", gender: "female", city: "Valletta", country: "Malta", preferredLanguage: "Maltese", trait: "shy" }
];

export function pickRandomPersona(random = Math.random) {
  return PERSONAS[Math.floor(random() * PERSONAS.length)];
}
