import type { ITablePersistenceDTO } from '../../ports/mappers/TableMapper';

/**
 * The Table document as ShareDB serves it: without the fields and the views, which are documents of
 * their own. Everyone who may see the table in a list hears this one, the visitors of a project
 * share among them, while a view carries its share link and settings.
 */
export const toTableDocument = ({
  fields: _fields,
  views: _views,
  ...table
}: ITablePersistenceDTO): Omit<ITablePersistenceDTO, 'fields' | 'views'> => table;
