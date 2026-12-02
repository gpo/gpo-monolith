import type { ExtractFiles } from '../legacy/civicrm-extract.js';

/**
 * A small CiviCRM extract (#191) in the documented format: a 2019 annual
 * period, three contributors (one an organization from before the ban, one
 * with no address), five contributions, and receipts that are issued,
 * cancelled and replaced, lost, and partly receipted. Contribution 9005 is
 * never receipted.
 */
export function sampleExtract(): Required<ExtractFiles> {
  return {
    periods: ['period_id,name,kind,starts_on,ends_on,riding_numbers', '50,2019 Annual,ANNUAL,2019-01-01,2019-12-31,', ''].join('\n'),
    contributors: [
      'contact_id,first_name,last_name,organization_name,contributor_type,email,street_address,city,province,postal_code,country',
      '1234,Pat,Legacy,,I,pat@example.org,12 Elm St,Guelph,ON,n1h 1a1,CA',
      '5678,,,Acme Hardware Ltd,C,,1 Industrial Rd,Toronto,ON,M5V 1A1,CA',
      '91,Sam,Oldtimer,,,,,,,,',
      '',
    ].join('\n'),
    contributions: [
      'contribution_id,contact_id,amount,received_date,period_id,entity,riding_number,received_by,contribution_type,payment_method,status,non_deductible_amount',
      '9001,1234,100.00,2019-03-15,50,P,,GPO,MO,CHEQUE,received,',
      '9002,1234,300,2019-06-02,50,A,47,ENTITY,MO,CARD,,',
      '9003,5678,"1,000.00",2019-09-09 14:30:00,50,P,,,,,,',
      '9004,91,50,2019-10-01,50,P,,,,,,10',
      '9005,1234,25,2019-11-11,50,P,,,,,,',
      '',
    ].join('\n'),
    receipts: [
      'receipt_number,contact_id,issue_date,status,allocations,recipient,name_on_receipt,street_address,city,province,postal_code,country,replaced_by',
      '402100,1234,2019-12-31,I,9001,Green Party of Ontario,,,,,,,',
      '402101,1234,2019-07-01,C,9002:300,,Pat Legacey,,,,,,402102',
      '402102,1234,2019-07-15,I,9002,,,,,,,,',
      '402600,5678,2020-01-20,L,9003:500,,,,,,,,',
      '402104,91,2020-02-01,I,9004,,,,,,,,',
      '',
    ].join('\n'),
  };
}
