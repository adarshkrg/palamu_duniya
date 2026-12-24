'use strict';
// These must match the label names used on the Blogger site exactly.
const DISTRICTS = [
  'पलामू', 'गढ़वा', 'लातेहार', 'रांची', 'धनबाद', 'बोकारो', 'हजारीबाग', 'गिरिडीह',
  'देवघर', 'दुमका', 'पूर्वी सिंहभूम', 'पश्चिमी सिंहभूम', 'सरायकेला-खरसावां', 'चतरा',
  'कोडरमा', 'रामगढ़', 'लोहरदगा', 'गुमला', 'सिमडेगा', 'खूंटी', 'गोड्डा', 'साहिबगंज',
  'पाकुड़', 'जामताड़ा',
];
// Allowed on stories that are not about a single district.
const WIDE_LOCATIONS = ['झारखंड', 'देश'];
const CATEGORIES = [
  'राजनीति', 'अपराध', 'शिक्षा', 'स्वास्थ्य', 'रोजगार', 'खेल', 'कृषि', 'व्यापार',
  'मनोरंजन', 'धर्म व संस्कृति',
];
const CATEGORY_SYNONYMS = {
  'नौकरी': 'रोजगार', 'क्रिकेट': 'खेल', 'घटना': 'अपराध', 'पर्व और त्यौहार': 'धर्म व संस्कृति',
};
const DESIGNATIONS = ['जिला संवाददाता', 'प्रखंड संवाददाता', 'ब्यूरो चीफ', 'विशेष संवाददाता', 'फोटो पत्रकार'];

// Devanagari nukta letters (ढ़, ड़) have two Unicode spellings; NFC settles on one.
const norm = (s) => String(s ?? '').normalize('NFC').trim();
const lookup = (list) => new Map(list.map((x) => [norm(x), x]));
const districtMap = lookup([...DISTRICTS, ...WIDE_LOCATIONS]);
const categoryMap = lookup(CATEGORIES);
const synonymMap = new Map(Object.entries(CATEGORY_SYNONYMS).map(([k, v]) => [norm(k), v]));

const asDistrict = (s) => districtMap.get(norm(s)) || null;
const asCategory = (s) => categoryMap.get(norm(s)) || null;

function classifyLabels(labels) {
  const found = labels.map(asDistrict).filter(Boolean);
  const district = found.find((d) => DISTRICTS.includes(d)) || found[0] || '';
  let category = '';
  for (const l of labels) {
    category = asCategory(l) || synonymMap.get(norm(l)) || '';
    if (category) break;
  }
  return { district, category };
}
module.exports = { DISTRICTS, WIDE_LOCATIONS, CATEGORIES, DESIGNATIONS, asDistrict, asCategory, classifyLabels, norm };
