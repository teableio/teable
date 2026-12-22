import { Events } from '../../event-emitter/events';
import { SpaceController } from './space.controller';

describe('SpaceController', () => {
  describe('permanentDeleteSpace', () => {
    const setup = () => {
      const spaceService = {
        mustTrashBeforePermanentDelete: vi.fn().mockResolvedValue(true),
        permanentDeleteSpace: vi.fn(),
      };
      const eventEmitterService = { emitAsync: vi.fn() };
      const cls = { get: vi.fn().mockReturnValue({ id: 'usr1' }) };
      const controller = Object.assign(Object.create(SpaceController.prototype), {
        spaceService,
        eventEmitterService,
        cls,
      }) as SpaceController;
      const deleteSpace = vi.spyOn(controller, 'deleteSpace').mockResolvedValue(undefined as never);
      return { controller, spaceService, eventEmitterService, deleteSpace };
    };

    it('purges a space that another delete moved to the trash first', async () => {
      const { controller, spaceService, deleteSpace } = setup();
      deleteSpace.mockRejectedValue(new Error('Space not found'));
      spaceService.mustTrashBeforePermanentDelete
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);

      await expect(controller.permanentDeleteSpace('spc1')).resolves.toEqual({
        spaceId: 'spc1',
        permanent: true,
      });
      expect(spaceService.permanentDeleteSpace).toHaveBeenCalledWith('spc1');
    });

    it.each([
      ['the space is still in use', async () => true],
      [
        'the re-check fails too',
        async () => {
          throw new Error('Connection lost');
        },
      ],
    ])('stops with the error of its own delete when %s', async (_case, recheck) => {
      const { controller, spaceService, deleteSpace } = setup();
      const failure = new Error('Space not found');
      deleteSpace.mockRejectedValue(failure);
      spaceService.mustTrashBeforePermanentDelete
        .mockResolvedValueOnce(true)
        .mockImplementationOnce(recheck);

      await expect(controller.permanentDeleteSpace('spc1')).rejects.toBe(failure);
      expect(spaceService.permanentDeleteSpace).not.toHaveBeenCalled();
    });

    it('leaves the space in the trash with the delete route event when the purge fails', async () => {
      const { controller, spaceService, eventEmitterService } = setup();
      const failure = new Error('busy');
      spaceService.mustTrashBeforePermanentDelete
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
      spaceService.permanentDeleteSpace.mockRejectedValue(failure);

      await expect(controller.permanentDeleteSpace('spc1')).rejects.toBe(failure);
      expect(eventEmitterService.emitAsync).toHaveBeenCalledOnce();
      const [name, event] = eventEmitterService.emitAsync.mock.calls[0];
      expect(name).toBe(Events.SPACE_DELETE);
      expect(event.payload).toEqual({ spaceId: 'spc1', permanent: undefined });
    });

    it('sends no event when the space was restored before the purge failed', async () => {
      const { controller, spaceService, eventEmitterService } = setup();
      spaceService.permanentDeleteSpace.mockRejectedValue(new Error('busy'));

      await expect(controller.permanentDeleteSpace('spc1')).rejects.toThrow('busy');
      expect(eventEmitterService.emitAsync).not.toHaveBeenCalled();
    });

    it('sends no event when it cannot tell whether the space was restored', async () => {
      const { controller, spaceService, eventEmitterService } = setup();
      const failure = new Error('not in the trash');
      spaceService.mustTrashBeforePermanentDelete
        .mockResolvedValueOnce(true)
        .mockRejectedValueOnce(new Error('Connection lost'));
      spaceService.permanentDeleteSpace.mockRejectedValue(failure);

      await expect(controller.permanentDeleteSpace('spc1')).rejects.toBe(failure);
      expect(eventEmitterService.emitAsync).not.toHaveBeenCalled();
    });

    it('sends no event of its own when another delete trashed the space and the purge fails', async () => {
      const { controller, spaceService, deleteSpace, eventEmitterService } = setup();
      deleteSpace.mockRejectedValue(new Error('Space not found'));
      spaceService.mustTrashBeforePermanentDelete
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
      spaceService.permanentDeleteSpace.mockRejectedValue(new Error('busy'));

      await expect(controller.permanentDeleteSpace('spc1')).rejects.toThrow('busy');
      expect(eventEmitterService.emitAsync).not.toHaveBeenCalled();
    });
  });
});
