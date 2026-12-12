export type CountryOption = {
  label: string;
  value: string;
};

export const COUNTRY_LIST: CountryOption[] = [
  { label: "Canada", value: "CA" },
  { label: "United States", value: "US" },
];

// Canadian provinces/territories. QC brings Quebec Law 25 fines into the risk model.
export const CA_PROVINCES: CountryOption[] = [
  { label: "Alberta", value: "AB" },
  { label: "British Columbia", value: "BC" },
  { label: "Manitoba", value: "MB" },
  { label: "New Brunswick", value: "NB" },
  { label: "Newfoundland and Labrador", value: "NL" },
  { label: "Northwest Territories", value: "NT" },
  { label: "Nova Scotia", value: "NS" },
  { label: "Nunavut", value: "NU" },
  { label: "Ontario", value: "ON" },
  { label: "Prince Edward Island", value: "PE" },
  { label: "Quebec", value: "QC" },
  { label: "Saskatchewan", value: "SK" },
  { label: "Yukon", value: "YT" },
];
export const CA_PROVINCE_CODES = CA_PROVINCES.map((p) => p.value);
