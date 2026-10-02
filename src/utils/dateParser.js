/**
 * Date parsing utilities for TPO date strings.
 */

/**
 * Parses a TPO date and time string into a JavaScript Date object in Indian Standard Time (IST, UTC+05:30).
 * TPO dates are formatted as: dateStr = "26-May-2026", timeStr = "15:00"
 * @param {string} dateStr 
 * @param {string} timeStr 
 * @returns {Date}
 */
function parseTpoDateToIST(dateStr, timeStr = '00:00') {
  if (!dateStr || typeof dateStr !== 'string') {
    throw new Error(`Invalid date string received: "${dateStr}"`);
  }

  const months = {
    jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
    jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12'
  };

  const cleanDate = dateStr.trim();
  const cleanTime = (timeStr || '00:00').trim();

  const parts = cleanDate.split('-');
  if (parts.length !== 3) {
    throw new Error(`Invalid date format received from TPO: "${dateStr}"`);
  }

  const day = parts[0].padStart(2, '0');
  const monthName = parts[1].toLowerCase();
  const month = months[monthName];
  if (!month) {
    throw new Error(`Invalid month name received from TPO: "${parts[1]}"`);
  }
  const year = parts[2];

  const timeParts = cleanTime.split(':');
  const hour = (timeParts[0] || '0').padStart(2, '0');
  const minute = (timeParts[1] || '0').padStart(2, '0');

  // Create ISO string with Indian Standard Time offset (+05:30)
  const isoString = `${year}-${month}-${day}T${hour}:${minute}:00+05:30`;
  const parsedDate = new Date(isoString);

  if (isNaN(parsedDate.getTime())) {
    throw new Error(`Failed to parse constructed date string: ${isoString}`);
  }

  return parsedDate;
}

module.exports = {
  parseTpoDateToIST
};
