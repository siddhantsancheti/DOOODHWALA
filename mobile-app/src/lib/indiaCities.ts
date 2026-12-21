import { INDIA_STATES } from './indiaStates';

/**
 * Cities offered for each state, so a milkman picks his city instead of
 * typing it. Free text gave us "Aurangabad", "aurangabad", "Ch. Sambhajinagar"
 * and "Sambhaji nagar" for one place, which makes grouping milkmen by area
 * guesswork.
 *
 * Maharashtra is covered properly because that is where DOOODHWALA operates.
 * Every other state carries its major cities only - enough for someone to
 * complete signup, not a gazetteer. Add to a list as you move into a place.
 *
 * Names are the current official ones: Chhatrapati Sambhajinagar, not
 * Aurangabad; Dharashiv, not Osmanabad; Ahilyanagar, not Ahmednagar. The
 * picker matches on what is typed, so someone searching an old name finds
 * nothing - see the note where this is used.
 */
export const CITIES_BY_STATE: Record<string, readonly string[]> = {
  'Maharashtra': [
    'Ahilyanagar', 'Akola', 'Alibag', 'Amravati', 'Baramati', 'Beed',
    'Bhandara', 'Bhiwandi', 'Bhusawal', 'Buldhana', 'Chandrapur',
    'Chhatrapati Sambhajinagar', 'Dharashiv', 'Dhule', 'Gadchiroli', 'Gondia',
    'Hingoli', 'Ichalkaranji', 'Jalgaon', 'Jalna', 'Kalyan-Dombivli',
    'Kolhapur', 'Latur', 'Lonavala', 'Malegaon', 'Mira-Bhayandar', 'Mumbai',
    'Nagpur', 'Nanded', 'Nandurbar', 'Nashik', 'Navi Mumbai', 'Palghar',
    'Panvel', 'Parbhani', 'Pimpri-Chinchwad', 'Pune', 'Ratnagiri', 'Sangli',
    'Satara', 'Sawantwadi', 'Shirdi', 'Solapur', 'Thane', 'Ulhasnagar',
    'Vasai-Virar', 'Wardha', 'Washim', 'Yavatmal',
  ],
  'Andhra Pradesh': [
    'Anantapur', 'Chittoor', 'Eluru', 'Guntur', 'Kadapa', 'Kakinada',
    'Kurnool', 'Nellore', 'Rajahmundry', 'Tirupati', 'Vijayawada',
    'Visakhapatnam',
  ],
  'Arunachal Pradesh': ['Itanagar', 'Naharlagun', 'Pasighat', 'Tawang', 'Ziro'],
  'Assam': [
    'Dibrugarh', 'Guwahati', 'Jorhat', 'Nagaon', 'Silchar', 'Tezpur',
    'Tinsukia',
  ],
  'Bihar': [
    'Ara', 'Begusarai', 'Bhagalpur', 'Darbhanga', 'Gaya', 'Muzaffarpur',
    'Patna', 'Purnia', 'Saharsa',
  ],
  'Chhattisgarh': [
    'Bhilai', 'Bilaspur', 'Durg', 'Jagdalpur', 'Korba', 'Raigarh', 'Raipur',
  ],
  'Goa': ['Madgaon', 'Mapusa', 'Panaji', 'Ponda', 'Vasco da Gama'],
  'Gujarat': [
    'Ahmedabad', 'Anand', 'Bharuch', 'Bhavnagar', 'Gandhinagar', 'Jamnagar',
    'Junagadh', 'Nadiad', 'Navsari', 'Rajkot', 'Surat', 'Vadodara', 'Valsad',
  ],
  'Haryana': [
    'Ambala', 'Faridabad', 'Gurugram', 'Hisar', 'Karnal', 'Panipat', 'Rohtak',
    'Sonipat', 'Yamunanagar',
  ],
  'Himachal Pradesh': [
    'Dharamshala', 'Kullu', 'Mandi', 'Shimla', 'Solan', 'Una',
  ],
  'Jharkhand': [
    'Bokaro', 'Deoghar', 'Dhanbad', 'Hazaribagh', 'Jamshedpur', 'Ranchi',
  ],
  'Karnataka': [
    'Ballari', 'Belagavi', 'Bengaluru', 'Davangere', 'Dharwad', 'Hubballi',
    'Kalaburagi', 'Mangaluru', 'Mysuru', 'Shivamogga', 'Tumakuru', 'Udupi',
  ],
  'Kerala': [
    'Alappuzha', 'Kannur', 'Kochi', 'Kollam', 'Kottayam', 'Kozhikode',
    'Malappuram', 'Palakkad', 'Thrissur', 'Thiruvananthapuram',
  ],
  'Madhya Pradesh': [
    'Bhopal', 'Dewas', 'Gwalior', 'Indore', 'Jabalpur', 'Rewa', 'Sagar',
    'Satna', 'Ujjain',
  ],
  'Manipur': ['Imphal', 'Thoubal'],
  'Meghalaya': ['Shillong', 'Tura'],
  'Mizoram': ['Aizawl', 'Lunglei'],
  'Nagaland': ['Dimapur', 'Kohima'],
  'Odisha': [
    'Balasore', 'Berhampur', 'Bhubaneswar', 'Cuttack', 'Puri', 'Rourkela',
    'Sambalpur',
  ],
  'Punjab': [
    'Amritsar', 'Bathinda', 'Hoshiarpur', 'Jalandhar', 'Ludhiana', 'Mohali',
    'Patiala', 'Pathankot',
  ],
  'Rajasthan': [
    'Ajmer', 'Alwar', 'Bharatpur', 'Bhilwara', 'Bikaner', 'Jaipur',
    'Jodhpur', 'Kota', 'Sikar', 'Udaipur',
  ],
  'Sikkim': ['Gangtok', 'Namchi'],
  'Tamil Nadu': [
    'Chennai', 'Coimbatore', 'Erode', 'Madurai', 'Salem', 'Thanjavur',
    'Tiruchirappalli', 'Tirunelveli', 'Tiruppur', 'Vellore',
  ],
  'Telangana': [
    'Hyderabad', 'Karimnagar', 'Khammam', 'Nizamabad', 'Ramagundam',
    'Secunderabad', 'Warangal',
  ],
  'Tripura': ['Agartala', 'Udaipur'],
  'Uttar Pradesh': [
    'Agra', 'Aligarh', 'Ayodhya', 'Bareilly', 'Ghaziabad', 'Gorakhpur',
    'Jhansi', 'Kanpur', 'Lucknow', 'Meerut', 'Moradabad', 'Noida',
    'Prayagraj', 'Varanasi',
  ],
  'Uttarakhand': [
    'Dehradun', 'Haldwani', 'Haridwar', 'Nainital', 'Roorkee', 'Rudrapur',
  ],
  'West Bengal': [
    'Asansol', 'Darjeeling', 'Durgapur', 'Howrah', 'Kharagpur', 'Kolkata',
    'Siliguri',
  ],
  // Union territories
  'Andaman and Nicobar Islands': ['Port Blair'],
  'Chandigarh': ['Chandigarh'],
  'Dadra and Nagar Haveli and Daman and Diu': ['Daman', 'Diu', 'Silvassa'],
  'Delhi': ['New Delhi', 'Delhi'],
  'Jammu and Kashmir': ['Anantnag', 'Baramulla', 'Jammu', 'Srinagar'],
  'Ladakh': ['Kargil', 'Leh'],
  'Lakshadweep': ['Kavaratti'],
  'Puducherry': ['Karaikal', 'Puducherry'],
};

/** Cities for a state, or an empty list when no state is chosen yet. */
export function citiesForState(state: string): readonly string[] {
  return CITIES_BY_STATE[state] ?? [];
}

// Every state in the picker must offer at least one city, or choosing it
// leaves the milkman with an empty list and no way to finish signup.
if (__DEV__) {
  const missing = INDIA_STATES.filter((s) => !CITIES_BY_STATE[s]?.length);
  if (missing.length) {
    console.warn(`[indiaCities] states with no cities: ${missing.join(', ')}`);
  }
}
