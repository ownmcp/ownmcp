# Source of the pointer movements

`movements.json` holds mouse movements of 17 people from the dataset **AdSERP: A Versatile Dataset of Mouse and Eye Movements on Search Engine Results Pages** by Kayhan Latifzadeh, Jacek Gwizdka and Luis A. Leiva, 2025.

- Dataset: https://doi.org/10.5281/zenodo.15236546, file `mouse-movement-data.zip`
- Paper: https://doi.org/10.1145/3726302.3730325
- Licence: Creative Commons Attribution 4.0 International (`CC-BY-4.0`), https://creativecommons.org/licenses/by/4.0/

Changes: `scripts/pointer-movements.ts` picks 17 of the 47 people, cuts their recordings into 3,838 movements of at most 4 s and 810 pauses before a press, and sorts them by length. Each movement starts at zero, in place and in time. The file has no name or number of a person, no page, no address and no date.

The people gave written consent, and the Ethics Review Panel of the University of Luxembourg approved the study (ERP 21-055). The consent form is not public, so nobody here has read what it says about reuse.

# Source of the place inside a target

The spread of the presses in `path.ts` is one number, fitted to 73,835 clicks of 167 people from the dataset **Study-Data: Longitudinal Study about the relationship between computer mouse usage and emotional states** by P. Freihaut and A. S. Göritz, 2022. No recording of it is in this repository.

- Dataset: https://doi.org/10.5281/zenodo.6559329, file `mouse-task.json.gz`
- Licence: Creative Commons Attribution 4.0 International (`CC-BY-4.0`), https://creativecommons.org/licenses/by/4.0/
